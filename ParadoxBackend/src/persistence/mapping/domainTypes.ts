/*
 * Original work Copyright (C) 2026 gwog :3 (SyST3MDeV/Undaunted)
 * Modified work Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 *
 * Licensed under the GNU Affero General Public License v3.0.
 * You may obtain a copy of the License at the root of this repository.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// Domain persistence types for the persistence boundary (originally introduced for
// WP-MONGO-1 Phase M1, during the SQLite -> MongoDB migration).
//
// These types describe the persisted shape as MongoDB documents (see
// src/persistence/mongo/repositories/*) map them today. They are intentionally NOT the
// wire/response shapes (those are built by controllers via TransformDbCharacterToWireCharacter
// etc.). The SQLite/Drizzle adapter these types originally mirrored has been fully removed
// (see Plans/WP_MONGO_1_M9_SQLITE_REMOVAL.md) — MongoDB is the sole persistence provider.
//
// Field naming intentionally still matches the old Drizzle schema's column names in most
// places; that was a deliberate migration-era choice (Phase M2's mechanical mapping) and
// has simply never needed to change since, not a sign the SQLite adapter is still present.

export interface AccountRecord {
    userId: string;
    name: string;
    notes: number;
}

export interface CharacterRecord {
    characterId: string;
    userId: string;
    createdDate: string;
    lastModifiedDate: string;
    name: string;
    updateVersion: number;
    /** Raw JSON text blob, exactly as persisted. Callers parse/normalize it themselves. */
    data: string;
}

export interface InventoryRecord {
    characterId: string;
    /** Populated on newly-created rows so the existing userId index is actually usable for
     *  lookups/audits. Optional because older migrated rows may not have it (matches how the
     *  SQLite-era rows were, before this field was tracked here at all). */
    userId?: string;
    /** Raw JSON text blob (array), exactly as persisted. */
    instancedItems: string;
    /** Raw JSON text blob (array), exactly as persisted. */
    stackedItems: string;
    /** [hardening] Optimistic-concurrency counter, incremented on every successful write.
     *  Optional because older rows created before this field existed may not have it yet (treated
     *  as revision 0 by the repository). Callers that read-modify-write must pass the revision
     *  they read back to updateBoth() so a concurrent writer's change isn't silently overwritten. */
    revision?: number;
    /** [hardening] Tags which starterManifest.ts manifest version seeded this row at account
     *  creation (or migration) time - e.g. "starter-1.12-v1". Optional/absent on rows created
     *  before this tracking existed. Purely informational (audit trail), never read by any
     *  runtime code path to change behavior. */
    bootstrapVersion?: string;
}

// [hardening] Idempotency ledger for POST /inventory. _id = sha256(userId, characterId,
// transactionId) - the key is bound to the acting user AND character, not the client-supplied
// transactionId alone, so one user can never collide with or replay another user's transactionId.
// A transaction is inserted as "pending" BEFORE any mutation runs (inside the same Mongo
// transaction as the wallet/inventory writes); if the same (user, character, transaction) tuple is
// replayed (network retry, duplicate send), the insert hits a duplicate-key error instead of
// re-applying the grant/spend, and the ORIGINAL stored result is returned instead.
export interface InventoryTransactionRecord {
    transactionId: string;
    userId: string;
    characterId: string;
    /** [hardening] Canonical SHA-256 of the mutation body (add/remove/save collections). Stored
     *  SEPARATELY from `_id` on purpose: the `_id` binds idempotency to who/what/which-transaction,
     *  while requestHash detects a transactionId REUSED with a different body. Same key + same
     *  requestHash replays the stored result; same key + different requestHash is rejected without
     *  mutating. It must NOT be part of `_id`, or a changed body would just execute as new. */
    requestHash: string;
    status: "pending" | "completed";
    /** The exact response payload RunInventoryTransaction returned; replayed verbatim on retry. */
    result?: unknown;
    createdAt: string;
    completedAt?: string;
    /** [2026-10-18] An operator grant's note (services/operatorGrants.ts): what it added, so a revert can take it back. */
    operatorGrant?: unknown;
    /** [2026-10-18] The note of a revert of an operator grant. */
    operatorGrantRevert?: unknown;
    /** [2026-10-24] A Support a Creator reward's note (services/creatorProgram.ts): the claim, its kind, creator, code and kit. */
    creatorReward?: unknown;
}

export interface LoadoutRecord {
    characterId: string;
    userId: string;
    /** Raw JSON text blob (array of loadout slots), exactly as persisted. */
    loadouts: string;
    /** Raw JSON text blob (object), exactly as persisted. */
    persistent: string;
    /** Zero-based loadout selected for gameplay. Legacy rows without this field select slot 0. */
    activeIndex?: number;
    /** Total currently entitled/visible slots, including the default account slot. Stored slot
     *  contents may be longer so a corrected entitlement never destroys legacy player data. */
    unlockedTotalSlots?: number;
    /** [hardening] Optimistic-concurrency counter, incremented on every successful write. See
     *  InventoryRecord.revision for the full rationale — same pattern here. */
    revision?: number;
    /** [hardening] See InventoryRecord.bootstrapVersion — same audit-trail purpose. */
    bootstrapVersion?: string;
}

export interface WalletRecord {
    userId: string;
    /** Real BSON subdocument {catalogId: quantity}, each value a genuine number field (not a JSON blob). */
    balances: Record<string, number>;
    /** [hardening] See InventoryRecord.bootstrapVersion — same audit-trail purpose. */
    bootstrapVersion?: string;
}

// Account-level entitlement grants (`entitlements` collection, _id = userId). Matches the real
// captured GET /entitlementsv2 element shape; `grantedAt`/`sourceSkuId` are ours, for audit only,
// and are never serialized to the client.
export interface EntitlementRecord {
    userId: string;
    entitlements: {
        name: string;
        duration: number;
        activatedDate: string | null;
        grantedAt?: string;
        sourceSkuId?: string;
    }[];
}

export interface PlayerJourneyRecord {
    userId: string;
    /** Raw JSON text blob (nodes dict), exactly as persisted. */
    nodes: string;
    updateVersion: number;
    /** Server-owned monotonic revision used exclusively for database CAS. */
    revision: number;
}

export interface BreadcrumbsRecord {
    characterId: string;
    userId: string;
    /** Raw JSON text blob (array), exactly as persisted. */
    breadcrumbs: string;
    updateVersion: number;
}

export interface EncounteredContentRecord {
    characterId: string;
    userId: string;
    /** Raw JSON text blob (array), exactly as persisted. */
    encounteredcontent: string;
}

export interface GameServerApiKeyRecord {
    id: number;
    keyHash: string | null;
}

export interface UserApiKeyRecord {
    userId: string;
    keyHash: string;
}

export interface UserApiKeyToRegisterRecord {
    userId: string;
    key: string;
}

export interface GameServerApiKeyToRegisterRecord {
    key: string;
}

// WP-1 (Plans/PROGRESSION_XP_COMBAT_DATA_IMPLEMENTATION_PLAN.md section 5.1). Canonical raw
// progression total per {userId, progressionId} pair. `progress` is the raw wire-contract total
// exactly as reported by the game server's XP-grant calls — this repository never derives rank
// or reward state; that is future work gated on validated 1.12 rank-table definitions (plan
// section 5.2/Phase 5).
export interface ProgressionTrackRecord {
    userId: string;
    progressionId: string;
    progress: number;
    confirmedFremiumRank: number;
    confirmedPremiumRank: number;
    updateVersion: number;
    createdAt: string;
    updatedAt: string;
    /** [2026-10-11] ExperienceTrack_Weapon_* only: the last weapon reforge (controllers/reforge.ts). */
    reforge?: WeaponReforgeState;
    /** [2026-10-11] PrestigeTrack_* only: prestige levels whose reward was already paid (wallet.ts). [2026-11-06] On a track with a
     *  premium pass (a season's Hunt Pass): the levels whose free share was paid. */
    prestigeClaimed?: number;
    /** [2026-11-06] The levels of a premium-pass track whose premium share was paid (wallet.ts). Absent on older rows: no premium share
     *  counts as paid (the game claims each premium share once). */
    prestigePremiumClaimed?: number;
}

/**
 * One weapon reforge (weapon prestige), stored on the weapon's ExperienceTrack row so the reset and its follow-ups are
 * single-document updates. The game resets the track (DELETE), then grants +1 on PrestigeTrack_Weapon_* and re-grants
 * the banked XP (progress over the level-20 cap) 0.5 s later; each of those is accepted once per reforge.
 */
export interface WeaponReforgeState {
    reforgeId: string;
    status: "open" | "closed";
    priorProgress: number;
    cap: number;
    banked: number;
    bankedRestored: number;
    prestigeGranted: boolean;
    openedAt: string;
    closedAt?: string;
}

/** Exactly-once result ledger entry for an authoritative gameserver XP grant. */
export interface ProgressionGrantRecord {
    grantId: string;
    userId: string;
    progressionId: string;
    amount: number;
    requestHash: string;
    status: "applied";
    result: ProgressionTrackRecord;
    createdAt: string;
}

// Durable per-account, per-season Escalation state. The wire endpoint uses snake_case,
// while persistence records use the same camelCase convention as the rest of this file.
// Talent/unlock entries are intentionally retained as opaque JSON-compatible objects:
// their exact wire fields are owned by the 1.12 game serializer and must round-trip
// without the backend deleting fields it does not understand.
// Per-account bounty state (GET/POST /bounty/:userId - see src/bountyState.ts for the merge rules). `bounty` is the
// wire object exactly as the game server sent it; `group` is the bounty component it belongs to.
export type BountyGroup = "base" | "daily" | "weekly" | "unassigned";

export interface StoredBounty {
    group: BountyGroup;
    bounty: Record<string, any>;
    /** Backend time this instance was first seen claimed (absent for claims stored before 10 Oct 14:00). */
    claimedAt?: string;
    /** The one currency grant this claim funded (season challenges: Cache Coins) - a claim funds at most one. */
    rewardCredit?: { catalogId: string; amount: number; transactionId: string; at: string };
    /** [2026-10-17] Backend time the game deleted this instance (POST /bounty/delete: a claimed drafted bounty, or a reset). A
     *  deleted instance is never served again, and no later save of the same instance brings it back (src/bountyState.ts). */
    deletedAt?: string;
}

/**
 * [2026-10-20] The quests and craftables an account tracks (GET/POST /progression/tracked_objectives): the game's own lists, kept as it
 * sends them (bounded by controllers/trackedObjectives.ts). One record per account.
 */
/** [2026-10-21] An account the dashboard put on the test channel (persistence/contracts/TestChannelRepository.ts). */
export interface TestChannelGrantRecord {
    userId: string;
    grantedAt: string;
    /** The admin account that granted it. */
    grantedBy: string;
    reason?: string;
}

export interface TrackedObjectivesRecord {
    userId: string;
    currentSet: string;
    omittedQuests: string[];
    trackedQuests: string[];
    /** The game's craftable entries as sent (strings or small objects). */
    trackedCraftables: unknown[];
    updatedAt: string;
}

/**
 * [2026-11-07] One weapon's trackers (the Weapon Part: Tracker items, such as Dodges): which tracker sits in which tracker slot and its
 * count. The game's hunt and hub servers add a tracker (POST /weapon_tracker/<account>/<weapon>/<slot>), save the counts
 * (PUT /weapon_tracker/<account>/<weapon>) and read them back (GET); routes/progression.ts. One record per account and weapon.
 */
export interface WeaponTrackerEntry {
    slot: number;
    progress: number;
    trackerId: string;
}

export interface WeaponTrackersRecord {
    userId: string;
    weaponId: string;
    trackers: WeaponTrackerEntry[];
    updatedAt: string;
}

export interface BountyStateRecord {
    userId: string;
    bounties: StoredBounty[];
    draftData: { base?: Record<string, unknown>; daily?: Record<string, unknown>; weekly?: Record<string, unknown> };
    /** UTC day (YYYY-MM-DD) a daily challenge's Cache Coins were last paid: at most one daily reward per day (14 Oct). */
    dailyRewardCreditedOn?: string;
    /** [2026-10-15] UTC day (YYYY-MM-DD) a realm host last added the daily premium draft token for this account: at most one per day
     *  (p2p/security/hostDraftPremium.ts). Kept on the account, not the character, and written in the grant's inventory transaction. */
    dailyPremiumDraftGrantedOn?: string;
    updateVersion: number;
    createdAt: string;
    updatedAt: string;
}

// Per-account cooldowns (GET /cooldown/:userId, PUT /cooldown/batch/:userId - see src/cooldownState.ts). `startedDate`
// is the game's own cooldown_started_date string, stored verbatim.
export interface CooldownStateRecord {
    userId: string;
    entries: { id: string; startedDate: string; updatedAt: string }[];
    updateVersion: number;
    createdAt: string;
    updatedAt: string;
}

/** [2026-10-18] One player's Gauntlet progress in one season (gauntlet/gauntletProgress.ts). */
export interface GauntletProgressRecord {
    userId: string;
    /** The season's gauntlet id (gauntlet/gauntletSeason.ts). */
    seasonId: string;
    /** Highest level completed (0 = none). */
    highestLevel: number;
    /** Most time left on a completion of highestLevel, in seconds. */
    bestRemainingSec: number;
    /** When highestLevel / bestRemainingSec were set: the earlier result ranks first on a tie. */
    bestAt: string;
    /** Every level completed this season, ascending. */
    levelsCompleted: number[];
    /** Levels whose Crest was paid. */
    crestLevels: number[];
    /** [2026-11-07] Guild milestone levels (every 5th level of the player's guild) whose Crest the player claimed ("Claim rewards"). */
    guildCrestLevels?: number[];
    /** Hunt sessions already counted (newest last, bounded): a report is counted once. */
    processedRuns: string[];
    /** Set once this season's unspent Crests became faded Crests (after the season), with the amount moved. */
    fadedAt?: string;
    fadedAmount?: number;
    /** Set once the faded Crests expired (after the Last Chance window). */
    fadeExpiredAt?: string;
    updateVersion: number;
    createdAt: string;
    updatedAt: string;
}

/**
 * [2026-10-23] One player's place in one won trial (controllers/trials.ts, trials/trialsBoards.ts): one record per player and run, so a
 * group run is the records that share its runKey, and deleting an account removes only its own records.
 */
export interface TrialsRunRecord {
    /** The run: the realm hunt that reported it ("<session>:<generation>"), or "gameserver:<the game's session id>". */
    runKey: string;
    userId: string;
    /** The hunt's weekly matchmaker row (Arena_MatchmakerHunt_<Easy|Hard|Elite>_NNN): the board's key. */
    trialRow: string;
    /** The trial id the hunt server sent (the game's own form). */
    reportedTrialId: string;
    difficulty: number;
    /** Elapsed time of the run in ms (lower ranks first). */
    completionMs: number;
    objectivesCompleted: number;
    /** The game's EWeaponType of the player's weapon. */
    weapon: number;
    playerRoleId: string;
    /** Players in the run (1 = solo). */
    partySize: number;
    /** The game's session id ("<build>/<session>"). */
    sessionId: string;
    /** The realm host that reported it (absent for a gameserver key). */
    hostAccountId?: string;
    at: string;
}

export interface EscalationProgressRecord {
    userId: string;
    seasonId: string;
    escalationLevel: number;
    nextLevelXp: number;
    talentsProgress: unknown[];
    unlockProgress: unknown[];
    updateVersion: number;
    createdAt: string;
    updatedAt: string;
}

// WP-1 stage 2 (plan section 6.3): raw capture of every POST /progression/:userId body BEFORE
// any reducer logic exists. Deliberately unstructured/passthrough — the plan explicitly forbids
// guessing delta-vs-absolute semantics before at least two sequential real payloads are compared
// (section 6.3 step 2-4). This is an append-only event log, not player state.
// WP-1 stage 2 (plan section 6.3 steps 3-5). Now that real sequential traffic has proven
// mastery/objective `value` fields are ABSOLUTE running totals (not deltas) — confirmed by
// comparing MasteryObjective_Weapon_Sword_Generic_Kills1 (value=1 -> value=2, completed_count
// 0 -> 1) and MasteryObjective_Behemoth_Embermane_Boop (value=3 -> value=5) across two real
// sequential payloads from the same session — this is the RESOLVED per-objective state,
// written by a monotonic max-guard reducer (never a naive `+=`, which the plan explicitly
// forbids without this proof). `completedCount` follows the same absolute-total rule.
export interface ProgressionObjectiveRecord {
    userId: string;
    objectiveId: string;
    value: number;
    completedCount: number;
    updatedAt: string;
}

export interface ProgressionObjectiveEventRecord {
    userId: string;
    /** Raw JSON text blob of the exact request body received, exactly as posted. */
    rawBody: string;
    receivedAt: string;
}

// [2026-10-24] Support a Creator (services/creatorProgram.ts): creators, their codes, reward kits linked to them, whom each
// player supports, and every reward claim. Everything is set from the manager's Creators page.

/** One line of a reward kit: a currency or stackable item and its amount. `label` is the dashboard's name for it (display only). */
export interface CreatorKitLine {
    catalogId: string;
    amount: number;
    label?: string;
}

/** A reward kit (_id = kitId). An archived kit can no longer be linked; links made before keep paying it. */
export interface CreatorRewardKitRecord {
    kitId: string;
    name: string;
    description?: string;
    items: CreatorKitLine[];
    archived: boolean;
    createdAt: string;
    createdBy: string;
    updatedAt: string;
    updatedBy: string;
    version: number;
}

/** A creator reward at a number of distinct supporters (paid once per creator and milestone). */
export interface CreatorMilestone {
    supporters: number;
    kitId: string;
}

/** A creator (_id = creatorId). `userId` is the creator's own account: creator rewards go there, and it may not support itself. */
export interface CreatorRecord {
    creatorId: string;
    name: string;
    userId?: string;
    active: boolean;
    note?: string;
    /** The kit a player gets for supporting this creator, unless the code names its own. */
    supporterKitId?: string;
    /** The kit the creator gets for each new supporter (once per supporter). */
    perSupporterKitId?: string;
    milestones: CreatorMilestone[];
    createdAt: string;
    createdBy: string;
    updatedAt: string;
    updatedBy: string;
    version: number;
}

/** A code players type in the store (_id = the code in lower case; `code` keeps the creator's spelling). */
export interface CreatorCodeRecord {
    code: string;
    creatorId: string;
    active: boolean;
    /** Overrides the creator's supporter kit for players who use this code. */
    supporterKitId?: string;
    createdAt: string;
    createdBy: string;
    updatedAt: string;
    updatedBy: string;
    version: number;
}

/** Whom a player supports now (_id = userId). It lasts until the player enters another code. */
export interface CreatorSupportRecord {
    userId: string;
    creatorId: string;
    code: string;
    since: string;
    firstSetAt: string;
    changes: number;
}

/** A player who has supported a creator at least once (_id = `${creatorId}:${userId}`): the milestone count. */
export interface CreatorSupporterRecord {
    creatorId: string;
    userId: string;
    code: string;
    firstAt: string;
}

export type CreatorClaimKind = "supporter" | "per_supporter" | "milestone";
export type CreatorClaimStatus = "pending" | "granted" | "failed";

/**
 * One reward (_id = claimId, which is also the inventory transaction id, so a kit is written at most once). "pending" waits for
 * something the recipient lacks (a character, the grant stop lifted) and is tried again; "failed" needs the operator.
 */
export interface CreatorClaimRecord {
    claimId: string;
    kind: CreatorClaimKind;
    recipientUserId: string;
    supporterUserId: string;
    creatorId: string;
    code: string;
    kitId: string;
    milestone?: number;
    /** What the kit held when the claim was made: a later kit edit does not change it. */
    items: CreatorKitLine[];
    status: CreatorClaimStatus;
    reason?: string;
    attempts: number;
    createdAt: string;
    updatedAt: string;
    grantedAt?: string;
}

/** The program's switches (_id = "settings"). */
export interface CreatorProgramSettingsRecord {
    enabled: boolean;
    /** "account": a player's supporter reward is paid once ever; "creator": once per creator they support. */
    supporterRewardScope: "account" | "creator";
    version: number;
    updatedAt?: string;
    updatedBy?: string;
}
