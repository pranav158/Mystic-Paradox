/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import crypto from "node:crypto";
import { Request, Response } from "express";
import { GetRepositories, LauncherAccountRecord } from "../persistence";
import { logger } from "../logger";
import { GetInventoryStoragePolicy } from "../inventoryStoragePolicy";
import { CreatorProgram, CreatorProgramDeps, CreatorProgramError } from "../services/creatorProgram";
import { ProductionGrantDeps } from "./adminGrants";

// [2026-10-24] The admin API of Support a Creator (services/creatorProgram.ts), for the manager's Creators page:
//   GET  /admin/v1/creator-program                                  settings, kits, creators (with their counts) and codes
//   PUT  /admin/v1/creator-program/settings                         { enabled, supporterRewardScope, expectedVersion }
//   POST /admin/v1/creator-program/kits                             { name, description?, items: [{ catalogId, amount, label? }] }
//   PUT  /admin/v1/creator-program/kits/:kitId                      the same + archived?, expectedVersion
//   POST /admin/v1/creator-program/creators                         { name, userId?, active?, note?, supporterKitId?, perSupporterKitId?, milestones? }
//   PUT  /admin/v1/creator-program/creators/:creatorId              the same + expectedVersion
//   GET  /admin/v1/creator-program/creators/:creatorId/supporters   every player who supported the creator, newest first
//   POST /admin/v1/creator-program/codes                            { code, creatorId, active?, supporterKitId? }
//   PUT  /admin/v1/creator-program/codes/:code                      { active, supporterKitId?, expectedVersion }
//   DELETE /admin/v1/creator-program/creators/:creatorId            { expectedVersion } (no codes, supporters or claims; 2026-11-07)
//   DELETE /admin/v1/creator-program/codes/:code                    { expectedVersion } (a code nobody used; 2026-11-07)
//   GET  /admin/v1/creator-program/claims?creatorId=&status=&kind=&userId=&before=&limit=
//   POST /admin/v1/creator-program/claims/:claimId/retry            pays a pending or failed claim now
// Every write is audited. Refusals answer { error: { code, message } }.

/** The production reads and writes: the creator collections, and the operator grants' account checks and inventory transaction. */
export function ProductionCreatorDeps(overrides: Partial<CreatorProgramDeps> = {},
    grantOverrides: Parameters<typeof ProductionGrantDeps>[0] = {}): CreatorProgramDeps {
    // grantOverrides: the grant deps behind the transaction (tests replace the grant-stop read inside it).
    const Grant = ProductionGrantDeps(grantOverrides);
    return {
        repo: () => GetRepositories().creatorProgram,
        nowMs: () => Date.now(),
        storagePolicy: (catalogId) => GetInventoryStoragePolicy(catalogId),
        findAccount: Grant.findAccount,
        grantsStopped: Grant.grantsStopped,
        findCharacterId: Grant.findCharacterId,
        readBalances: Grant.readBalances,
        transact: Grant.transact,
        findLedgerRow: Grant.findLedgerRow,
        ...overrides,
    };
}

let Program: CreatorProgram | undefined;
/** The process-wide creator program (its code-attempt counts live in memory). */
export function GetCreatorProgram(): CreatorProgram {
    Program ??= new CreatorProgram(ProductionCreatorDeps());
    return Program;
}
/** Tests: another program in place of the production one (undefined restores it). */
export function UseCreatorProgramForTest(program: CreatorProgram | undefined): void {
    Program = program;
}

function Actor(req: Request): LauncherAccountRecord {
    return (req as any).AdminAuth.account as LauncherAccountRecord;
}

function SendError(res: Response, error: unknown, what: string): void {
    if (error instanceof CreatorProgramError) {
        res.status(error.status).json({ error: { code: error.code, message: error.message } });
        return;
    }
    logger.error(`[CreatorProgram] ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
    res.status(500).json({ error: { code: "CREATOR_FAILED", message: "The request could not be completed." } });
}

async function Audit(req: Request, action: string, newState: unknown, targetUserId?: string): Promise<string> {
    const RequestId = crypto.randomUUID();
    await GetRepositories().admin.appendAudit({
        id: crypto.randomUUID(),
        actorUserId: Actor(req).userId,
        ...(targetUserId !== undefined ? { targetUserId } : {}),
        action,
        newState,
        ip: req.ip ?? "unknown",
        requestId: RequestId,
        createdAt: new Date().toISOString(),
    });
    return RequestId;
}

/** Runs one write, audits what it returned and answers it with the audit's request id. */
async function Write<T extends object>(req: Request, res: Response, action: string, run: (actor: string) => Promise<T>, target?: (result: T) => string | undefined): Promise<void> {
    try {
        const Result = await run(Actor(req).userId);
        const RequestId = await Audit(req, action, Result, target?.(Result));
        logger.info(`[CreatorProgram] ${action} by ${Actor(req).userId}`);
        res.json({ ...Result, requestId: RequestId });
    } catch (error) {
        SendError(res, error, action);
    }
}

export async function GetCreatorProgramOverview(_req: Request, res: Response): Promise<void> {
    try {
        res.json(await GetCreatorProgram().overview());
    } catch (error) {
        SendError(res, error, "overview");
    }
}

export const SaveCreatorSettings = (req: Request, res: Response) =>
    Write(req, res, "creator.settings", (actor) => GetCreatorProgram().saveSettings(req.body ?? {}, actor));

export const CreateCreatorKit = (req: Request, res: Response) =>
    Write(req, res, "creator.kit.create", (actor) => GetCreatorProgram().createKit(req.body ?? {}, actor));

export const UpdateCreatorKit = (req: Request, res: Response) =>
    Write(req, res, "creator.kit.update", (actor) => GetCreatorProgram().updateKit(String(req.params.kitId ?? ""), req.body ?? {}, actor));

export const CreateCreator = (req: Request, res: Response) =>
    Write(req, res, "creator.create", (actor) => GetCreatorProgram().createCreator(req.body ?? {}, actor), (creator) => creator.userId);

export const UpdateCreator = (req: Request, res: Response) =>
    Write(req, res, "creator.update", (actor) => GetCreatorProgram().updateCreator(String(req.params.creatorId ?? ""), req.body ?? {}, actor),
        (creator) => creator.userId);

export const CreateCreatorCode = (req: Request, res: Response) =>
    Write(req, res, "creator.code.create", (actor) => GetCreatorProgram().createCode(req.body ?? {}, actor));

export const UpdateCreatorCode = (req: Request, res: Response) =>
    Write(req, res, "creator.code.update", (actor) => GetCreatorProgram().updateCode(String(req.params.code ?? ""), req.body ?? {}, actor));

// [2026-11-07] Deletes: only a creator or code without history (services/creatorProgram.ts deleteCreator / deleteCode).
export const DeleteCreator = (req: Request, res: Response) =>
    Write(req, res, "creator.delete", () => GetCreatorProgram().deleteCreator(String(req.params.creatorId ?? ""), req.body ?? {}),
        (result) => result.deleted.userId);

export const DeleteCreatorCode = (req: Request, res: Response) =>
    Write(req, res, "creator.code.delete", () => GetCreatorProgram().deleteCode(String(req.params.code ?? ""), req.body ?? {}));

export async function ListCreatorSupporters(req: Request, res: Response): Promise<void> {
    try {
        res.json({ supporters: await GetCreatorProgram().listSupporters(String(req.params.creatorId ?? "")) });
    } catch (error) {
        SendError(res, error, "supporters");
    }
}

export async function ListCreatorClaims(req: Request, res: Response): Promise<void> {
    try {
        res.json({ claims: await GetCreatorProgram().listClaims(req.query ?? {}) });
    } catch (error) {
        SendError(res, error, "claims");
    }
}

export const RetryCreatorClaim = (req: Request, res: Response) =>
    Write(req, res, "creator.claim.retry", async () => ({ claim: await GetCreatorProgram().retryClaim(String(req.params.claimId ?? "")) }),
        (result) => result.claim.recipientUserId);
