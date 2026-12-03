import { GetMongoDb } from "../persistence/mongo/client";
import { Collections } from "../persistence/mongo/collections";
import { GetSqliteDirectAccess } from "../persistence";
import { ClientSession } from "mongodb";
import { ApplyDiagnosticsLogProfile, logger } from "../logger";
import { GetP2PExtension } from "../extensions/p2p";
import { LOG_UPLOAD_MODES, LogUploadMode, LogUploadModeOf } from "./logUploadAccess";
import { CheckCompensationTiers, CheckGrantPacks, CheckPackKits, CheckStarterPack, CompensationTier, GrantPack, PackKit, StarterPackSetting } from "./grantPacks";

export type GuardEnforcement = "OBSERVE" | "ENFORCE";
export type DiagnosticsProfile = "PRODUCTION" | "DEVELOPMENT";

// One singleton document (`operationsPolicy`, _id "global") with a shared optimistic `version`.
// An optional module may keep its own fields in the same document (src/extensions).
export interface OperationsPolicy {
    guardEnforcement: GuardEnforcement;
    diagnosticsProfile: DiagnosticsProfile;
    version: number;
    updatedAt?: string;
    updatedBy?: string;
    diagnosticsExpiresAt?: string;
    /**
     * [2026-10-18] The item-grant emergency stop: while true, every operator grant (preview, apply, revert) and the tester
     * tool refuse (423 GRANTS_STOPPED). Read per request, so it acts without a restart.
     */
    grantsStopped?: boolean;
    grantsStoppedAt?: string;
    grantsStoppedBy?: string;
    grantsStopReason?: string;
    /**
     * [2026-11-01] Who may send the launcher's "Upload logs" (services/logUploadAccess.ts): testers (absent, or a damaged value) or
     * everyone (after accepting the Privacy Policy that says so). Read per upload, no restart.
     */
    logUploads?: LogUploadMode;
    logUploadsUpdatedAt?: string;
    logUploadsUpdatedBy?: string;
    /**
     * [2026-10-27] Item packs (services/grantPacks.ts): the list, the starter pack new characters get, and a fresh start's
     * compensation tiers by playtime. Absent: none, starter off.
     */
    grantPacks?: GrantPack[];
    starterPack?: StarterPackSetting;
    compensationTiers?: CompensationTier[];
    /** [2026-11-01] One-time kits (services/grantPacks.ts PackKit). Absent: none. */
    packKits?: PackKit[];
    grantPacksUpdatedAt?: string;
    grantPacksUpdatedBy?: string;
    /** [2026-10-27] When the last fresh start ran (services/freshStart.ts): leaderboards count from it. */
    freshStartAt?: string;
    freshStartRunId?: string;
    /**
     * [2026-11-01] When the beta ended: the server's first fresh
     * start, kept when a later one runs (SetFreshStart). Absent on a server whose only fresh start ran before this field: that one
     * (freshStartAt) is the beta's end (BetaEndedAtMs).
     */
    betaEndedAt?: string;
}

/** [2026-11-01] The beta's end in force, or undefined when the policy cannot be read (playtime is then shown without the split). */
export async function BetaEndedAtMsNow(): Promise<number | undefined> {
    try {
        return BetaEndedAtMs(await GetOperationsPolicy());
    } catch {
        return undefined;
    }
}

/** [2026-11-01] When the beta ended (play before it is shown apart as beta playtime); undefined on a server that never had a fresh start. */
export function BetaEndedAtMs(policy: Pick<OperationsPolicy, "betaEndedAt" | "freshStartAt">): number | undefined {
    const At = Date.parse(policy.betaEndedAt ?? policy.freshStartAt ?? "");
    return Number.isFinite(At) ? At : undefined;
}

export const DEFAULT_OPERATIONS_POLICY: Readonly<OperationsPolicy> = {
    // A missing singleton is a deployment fault; these values cover the interval before repair.
    guardEnforcement: "ENFORCE",
    diagnosticsProfile: "PRODUCTION",
    version: 0,
    grantsStopped: false
};

export function OperationsPolicyWeakeningCodes(before: OperationsPolicy,
    after: Pick<OperationsPolicy, "guardEnforcement" | "diagnosticsProfile">): string[] {
    const codes: string[] = [];
    if (before.guardEnforcement === "ENFORCE" && after.guardEnforcement === "OBSERVE") {
        codes.push("GUARD_DOWNGRADE");
    }
    if (before.diagnosticsProfile === "PRODUCTION" && after.diagnosticsProfile === "DEVELOPMENT") {
        codes.push("DEVELOPMENT_DIAGNOSTICS");
    }
    return codes;
}

/**
 * [2026-10-30] A stored setting the server could not use as saved, and what it uses instead until the setting is saved again.
 * Shown to staff on the manager's Overview and Policies pages; players never see it.
 */
export interface SettingWarning {
    field: string;
    problem: string;
    usingInstead: string;
}

const LoggedSettingWarnings = new Set<string>();
const LOGGED_SETTING_WARNINGS_LIMIT = 500;

/**
 * [2026-10-30] Records one fallback: it joins `warnings` (when given, without a repeat of the same field and problem) and is logged
 * with logger.warn once per process for each distinct field and problem. Nothing is written back to the stored policy.
 */
export function NoteSettingWarning(warnings: SettingWarning[] | undefined, warning: SettingWarning,
    sink: { warn(message: string): void } = logger): void {
    if (warnings !== undefined && !warnings.some((known) => known.field === warning.field && known.problem === warning.problem)) {
        warnings.push(warning);
    }
    const key = `${warning.field}|${warning.problem}`;
    if (LoggedSettingWarnings.has(key)) return;
    if (LoggedSettingWarnings.size >= LOGGED_SETTING_WARNINGS_LIMIT) LoggedSettingWarnings.clear();
    LoggedSettingWarnings.add(key);
    sink.warn(`[OperationsPolicy] stored setting ${warning.field}: ${warning.problem}; using ${warning.usingInstead} until it is saved again`);
}

/** [2026-10-30] Adds the warnings of `more` to `into`, skipping a field and problem already there. */
export function MergeSettingWarnings(into: SettingWarning[], more: readonly SettingWarning[]): SettingWarning[] {
    for (const warning of more) {
        if (!into.some((known) => known.field === warning.field && known.problem === warning.problem)) into.push(warning);
    }
    return into;
}

/** [2026-10-30] Tests: forget which warnings were logged. */
export function ResetSettingWarningLogForTest(): void {
    LoggedSettingWarnings.clear();
}

/** [2026-10-30] A checker's error as a warning's problem: one line, without its closing full stop. */
function ProblemText(error: string): string {
    return error.replace(/[.\s]+$/, "");
}

/**
 * [2026-10-30] A stored field read through its checker: the checked value, or undefined (with a warning) when the stored value is damaged.
 * Absent (undefined or null) is not a warning: the default applies by design.
 */
function CheckedStoredField<T>(warnings: SettingWarning[] | undefined, field: string, raw: unknown,
    check: (value: unknown) => { ok: true; value: T } | { ok: false; error: string }, usingInstead: string): T | undefined {
    if (raw === undefined || raw === null) return undefined;
    const checked = check(raw);
    if (checked.ok) return checked.value;
    NoteSettingWarning(warnings, { field, problem: ProblemText(checked.error), usingInstead });
    return undefined;
}

/**
 * `extensionFieldsValid` is false when an optional module's fields of the same document are
 * malformed; the whole document then fails closed like a malformed core field.
 * [2026-10-30] `warnings` collects each fallback (see NoteSettingWarning); absent, the fallbacks are only logged.
 */
export function NormalizeOperationsPolicyRecord(record: any, now = Date.now(), extensionFieldsValid = true,
    warnings?: SettingWarning[]): {
    policy: OperationsPolicy;
    malformed: boolean;
} {
    const guardValid = record?.guardEnforcement === "OBSERVE" || record?.guardEnforcement === "ENFORCE";
    const diagnosticsValid = record?.diagnosticsProfile === "PRODUCTION" || record?.diagnosticsProfile === "DEVELOPMENT";
    const malformed = !guardValid || !diagnosticsValid || !extensionFieldsValid;
    if (record != undefined) NoteDamagedCoreSettings(record, warnings, guardValid, diagnosticsValid, extensionFieldsValid);
    const diagnosticsExpiresAt = typeof record?.diagnosticsExpiresAt === "string"
        ? record.diagnosticsExpiresAt : undefined;
    // A malformed Guard/diagnostics policy must not enable expanded logging.
    const diagnosticsActive = !malformed && diagnosticsValid && record.diagnosticsProfile === "DEVELOPMENT" &&
        diagnosticsExpiresAt != undefined && Date.parse(diagnosticsExpiresAt) > now;
    return {
        malformed,
        policy: {
            guardEnforcement: !malformed && guardValid ? record.guardEnforcement : "ENFORCE",
            diagnosticsProfile: diagnosticsActive ? "DEVELOPMENT" : "PRODUCTION",
            version: Number.isSafeInteger(record?.version) && record.version > 0 ? record.version : 0,
            updatedAt: typeof record?.updatedAt === "string" ? record.updatedAt : undefined,
            updatedBy: typeof record?.updatedBy === "string" ? record.updatedBy : undefined,
            diagnosticsExpiresAt: diagnosticsActive ? diagnosticsExpiresAt : undefined,
            // A grant-stop field of the wrong type fails closed: grants stay stopped until it is written again.
            grantsStopped: record?.grantsStopped === true || (record?.grantsStopped !== undefined && typeof record.grantsStopped !== "boolean"),
            grantsStoppedAt: typeof record?.grantsStoppedAt === "string" ? record.grantsStoppedAt : undefined,
            grantsStoppedBy: typeof record?.grantsStoppedBy === "string" ? record.grantsStoppedBy : undefined,
            grantsStopReason: typeof record?.grantsStopReason === "string" ? record.grantsStopReason : undefined,
            // [2026-11-01] Anything but "everyone" is testers only.
            logUploads: LogUploadModeOf(record ?? {}),
            logUploadsUpdatedAt: typeof record?.logUploadsUpdatedAt === "string" ? record.logUploadsUpdatedAt : undefined,
            logUploadsUpdatedBy: typeof record?.logUploadsUpdatedBy === "string" ? record.logUploadsUpdatedBy : undefined,
            // [2026-10-27] Damaged packs are dropped (and with them the starter pack and the tiers): nothing is given by itself.
            ...NormalizePackFields(record, warnings),
            grantPacksUpdatedAt: typeof record?.grantPacksUpdatedAt === "string" ? record.grantPacksUpdatedAt : undefined,
            grantPacksUpdatedBy: typeof record?.grantPacksUpdatedBy === "string" ? record.grantPacksUpdatedBy : undefined,
            freshStartAt: typeof record?.freshStartAt === "string" && Number.isFinite(Date.parse(record.freshStartAt)) ? record.freshStartAt : undefined,
            freshStartRunId: typeof record?.freshStartRunId === "string" ? record.freshStartRunId : undefined,
            betaEndedAt: typeof record?.betaEndedAt === "string" && Number.isFinite(Date.parse(record.betaEndedAt)) ? record.betaEndedAt : undefined
        }
    };
}

function NormalizePackFields(record: any, warnings?: SettingWarning[]): Pick<OperationsPolicy, "grantPacks" | "starterPack" | "compensationTiers" | "packKits"> {
    if (record?.grantPacks === undefined || record?.grantPacks === null) return {};
    const Packs = CheckGrantPacks(record.grantPacks);
    if (!Packs.ok) {
        NoteSettingWarning(warnings, { field: "grantPacks", problem: ProblemText(Packs.error),
            usingInstead: "no packs, so no starter pack and no compensation tiers" });
        return {};
    }
    const Starter = record?.starterPack === undefined ? undefined : CheckStarterPack(record.starterPack, Packs.value);
    const Tiers = record?.compensationTiers === undefined ? undefined : CheckCompensationTiers(record.compensationTiers, Packs.value);
    if (Starter !== undefined && !Starter.ok) {
        NoteSettingWarning(warnings, { field: "starterPack", problem: ProblemText(Starter.error), usingInstead: "the starter pack off" });
    }
    if (Tiers !== undefined && !Tiers.ok) {
        NoteSettingWarning(warnings, { field: "compensationTiers", problem: ProblemText(Tiers.error), usingInstead: "no compensation tiers" });
    }
    const Kits = record?.packKits === undefined ? undefined : CheckPackKits(record.packKits, Packs.value);
    if (Kits !== undefined && !Kits.ok) {
        NoteSettingWarning(warnings, { field: "packKits", problem: ProblemText(Kits.error), usingInstead: "no kits" });
    }
    return {
        grantPacks: Packs.value,
        ...(Starter?.ok ? { starterPack: Starter.value } : {}),
        ...(Tiers?.ok ? { compensationTiers: Tiers.value } : {}),
        ...(Kits?.ok ? { packKits: Kits.value } : {}),
    };
}

/**
 * [2026-10-30] The fallbacks of the core fields that are read inline above (the checked ones are noted by CheckedStoredField and the
 * helpers): each stored value the server does not use as saved is a warning, with what it uses instead.
 */
function ShownValue(value: unknown): string {
    const text = JSON.stringify(value) ?? String(value);
    return text.length > 40 ? `${text.slice(0, 40)}...` : text;
}

function NoteDamagedCoreSettings(record: any, warnings: SettingWarning[] | undefined, guardValid: boolean, diagnosticsValid: boolean,
    extensionFieldsValid: boolean): void {
    const note = (field: string, problem: string, usingInstead: string) => NoteSettingWarning(warnings, { field, problem, usingInstead });
    const unknown = (value: unknown) => value === undefined ? "missing" : `unknown value ${ShownValue(value)}`;
    const notBoolean = "not true or false";
    if (!guardValid) note("guardEnforcement", unknown(record.guardEnforcement), "ENFORCE");
    if (!diagnosticsValid) note("diagnosticsProfile", unknown(record.diagnosticsProfile), "PRODUCTION diagnostics");
    // A malformed module field fails the shared fields closed (see the P2P module's own warning for that field). Said only when that
    // changes the stored value; the fix is to save the damaged P2P setting, not these fields.
    if (guardValid && !extensionFieldsValid && record.guardEnforcement !== "ENFORCE") {
        note("guardEnforcement", "a P2P setting of this policy is damaged (listed with these warnings)", "ENFORCE while that P2P setting is damaged");
    }
    if (diagnosticsValid && !extensionFieldsValid && record.diagnosticsProfile !== "PRODUCTION") {
        note("diagnosticsProfile", "a P2P setting of this policy is damaged (listed with these warnings)",
            "PRODUCTION diagnostics while that P2P setting is damaged");
    }
    if (record.grantsStopped !== undefined && typeof record.grantsStopped !== "boolean") {
        note("grantsStopped", notBoolean, "stopped (every grant refuses)");
    }
    if (record.logUploads !== undefined && !LOG_UPLOAD_MODES.includes(record.logUploads)) {
        note("logUploads", unknown(record.logUploads), "testers only");
    }
}

export function ResolveDiagnosticsExpiry(current: OperationsPolicy,
    requestedProfile: DiagnosticsProfile, now = Date.now()): string | undefined {
    if (requestedProfile !== "DEVELOPMENT") return undefined;
    const existingExpiry = current.diagnosticsProfile === "DEVELOPMENT"
        ? current.diagnosticsExpiresAt : undefined;
    // Guard/reward edits submit the complete policy document. Preserve an already-active diagnostics
    // lease so those unrelated edits cannot silently renew verbose logging. A new lease is issued
    // only when production/expired diagnostics explicitly transition back to DEVELOPMENT.
    if (existingExpiry != undefined && Date.parse(existingExpiry) > now) return existingExpiry;
    return new Date(now + 2 * 60 * 60_000).toISOString();
}

/** The raw singleton document (null when missing). */
export async function ReadOperationsPolicyRecord(session?: ClientSession): Promise<any | null> {
    const Sqlite = GetSqliteDirectAccess();
    if (Sqlite) return Sqlite.readOperationsPolicyRecord(session);
    const db = await GetMongoDb();
    return db.collection(Collections.OperationsPolicy).findOne({ _id: "global" as any }, { session });
}

/**
 * Normalizes a document read by ReadOperationsPolicyRecord() and applies its logging profile.
 * [2026-10-30] `warnings` collects the stored settings used as a fallback (see NoteSettingWarning).
 */
export function ResolveOperationsPolicy(record: any | null, session?: ClientSession, warnings?: SettingWarning[]): OperationsPolicy {
    if (record == undefined) {
        // Reads inside a Mongo transaction must not mutate process-wide logging before that
        // transaction commits. Non-transactional reads represent durable policy and may apply it.
        if (session == undefined) ApplyDiagnosticsLogProfile(DEFAULT_OPERATIONS_POLICY.diagnosticsProfile);
        return { ...DEFAULT_OPERATIONS_POLICY };
    }
    const normalized = NormalizeOperationsPolicyRecord(record, Date.now(),
        GetP2PExtension().operations.policyFieldsValid(record), warnings);
    if (normalized.malformed) {
        logger.error("[OperationsPolicy] malformed global policy; forcing Guard ENFORCE and production diagnostics");
    }
    if (session == undefined) ApplyDiagnosticsLogProfile(normalized.policy.diagnosticsProfile);
    if (process.env.GUARD_ENFORCEMENT_OVERRIDE === "OBSERVE") {
        normalized.policy.guardEnforcement = "OBSERVE";
    }
    return normalized.policy;
}

export async function GetOperationsPolicy(session?: ClientSession): Promise<OperationsPolicy> {
    return ResolveOperationsPolicy(await ReadOperationsPolicyRecord(session), session);
}

export async function SetOperationsPolicy(input: Pick<OperationsPolicy, "guardEnforcement" | "diagnosticsProfile">,
    actorUserId: string, expectedVersion: number,
    session?: ClientSession): Promise<OperationsPolicy | undefined> {
    const updatedAt = new Date().toISOString();
    const current = await GetOperationsPolicy(session);
    const diagnosticsExpiresAt = ResolveDiagnosticsExpiry(current, input.diagnosticsProfile,
        Date.parse(updatedAt));
    const Sqlite = GetSqliteDirectAccess();
    if (Sqlite) {
        const applied = await Sqlite.updateOperationsPolicy(expectedVersion,
            { guardEnforcement: input.guardEnforcement, diagnosticsProfile: input.diagnosticsProfile, updatedAt,
                updatedBy: actorUserId, ...(diagnosticsExpiresAt ? { diagnosticsExpiresAt } : {}) },
            diagnosticsExpiresAt ? [] : ["diagnosticsExpiresAt"], session);
        return applied ? GetOperationsPolicy(session) : undefined;
    }
    const db = await GetMongoDb();
    const result = await db.collection(Collections.OperationsPolicy).updateOne(
        { _id: "global" as any, version: expectedVersion },
        { $set: { guardEnforcement: input.guardEnforcement, diagnosticsProfile: input.diagnosticsProfile,
            updatedAt, updatedBy: actorUserId, ...(diagnosticsExpiresAt ? { diagnosticsExpiresAt } : {}) },
            $unset: diagnosticsExpiresAt ? {} : { diagnosticsExpiresAt: "" }, $inc: { version: 1 } },
        { session }
    );
    if (result.modifiedCount !== 1) return undefined;
    return GetOperationsPolicy(session);
}

/**
 * [2026-10-18] Turns the item-grant emergency stop on or off (version-checked like every policy write). Returns the new policy, or
 * undefined when the version moved meanwhile. Turning it off clears who stopped it and why.
 */
export async function SetGrantsStop(stopped: boolean, actorUserId: string, reason: string, expectedVersion: number,
    session?: ClientSession): Promise<OperationsPolicy | undefined> {
    const updatedAt = new Date().toISOString();
    const fields: Record<string, unknown> = stopped
        ? { grantsStopped: true, grantsStoppedAt: updatedAt, grantsStoppedBy: actorUserId, grantsStopReason: reason, updatedAt, updatedBy: actorUserId }
        : { grantsStopped: false, updatedAt, updatedBy: actorUserId };
    const unset = stopped ? [] : ["grantsStoppedAt", "grantsStoppedBy", "grantsStopReason"];
    const Sqlite = GetSqliteDirectAccess();
    if (Sqlite) {
        const applied = await Sqlite.updateOperationsPolicy(expectedVersion, fields, unset, session);
        return applied ? GetOperationsPolicy(session) : undefined;
    }
    const db = await GetMongoDb();
    const result = await db.collection(Collections.OperationsPolicy).updateOne(
        { _id: "global" as any, version: expectedVersion },
        { $set: fields, $unset: Object.fromEntries(unset.map((name) => [name, ""])), $inc: { version: 1 } },
        { session }
    );
    if (result.modifiedCount !== 1) return undefined;
    return GetOperationsPolicy(session);
}

/** Writes `fields` (and removes `unset`) on the singleton, version-checked. Undefined when the version moved. */
async function UpdatePolicyFields(fields: Record<string, unknown>, unset: string[], expectedVersion: number,
    session?: ClientSession): Promise<OperationsPolicy | undefined> {
    const Sqlite = GetSqliteDirectAccess();
    if (Sqlite) {
        const applied = await Sqlite.updateOperationsPolicy(expectedVersion, fields, unset, session);
        return applied ? GetOperationsPolicy(session) : undefined;
    }
    const db = await GetMongoDb();
    const result = await db.collection(Collections.OperationsPolicy).updateOne(
        { _id: "global" as any, version: expectedVersion },
        { $set: fields, ...(unset.length > 0 ? { $unset: Object.fromEntries(unset.map((name) => [name, ""])) } : {}), $inc: { version: 1 } },
        { session });
    if (result.modifiedCount !== 1) return undefined;
    return GetOperationsPolicy(session);
}

/** [2026-11-01] Sets who may send logs (services/logUploadAccess.ts), version-checked like every policy write. Undefined when it moved. */
export async function SetLogUploadMode(mode: LogUploadMode, actorUserId: string, expectedVersion: number,
    session?: ClientSession): Promise<OperationsPolicy | undefined> {
    const updatedAt = new Date().toISOString();
    return UpdatePolicyFields({ logUploads: mode, logUploadsUpdatedAt: updatedAt, logUploadsUpdatedBy: actorUserId, updatedAt, updatedBy: actorUserId },
        [], expectedVersion, session);
}

/** [2026-10-27] Sets the item packs, the starter pack and the compensation tiers together, version-checked. Undefined when it moved. */
export async function SetGrantPackSettings(settings: { grantPacks: GrantPack[]; starterPack: StarterPackSetting; compensationTiers: CompensationTier[];
    packKits?: PackKit[] },
    actorUserId: string, expectedVersion: number, session?: ClientSession): Promise<OperationsPolicy | undefined> {
    const updatedAt = new Date().toISOString();
    return UpdatePolicyFields({ ...settings, grantPacksUpdatedAt: updatedAt, grantPacksUpdatedBy: actorUserId, updatedAt, updatedBy: actorUserId },
        [], expectedVersion, session);
}

