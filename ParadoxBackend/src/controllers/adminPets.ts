/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import crypto from "crypto";
import { Request, Response } from "express";
import { GetRepositories, LauncherAccountRecord } from "../persistence";
import { NormalizePetChoice, OwnedPets, PET_OFF, PetEntitlementName, PETS, PETS_GIVEN_NOW } from "../services/pets";

// [2026-10-31] "add a manager give pet option": one player's pet from the dashboard, while `!pet` is off and pets wait for their
// quest. The choice is the one `!pet` stored (launcherAccounts.petChoice): a pet name, or "off" for none. The city hub reads it within
// seconds (GET /mystic/v1/pets).
//   GET /admin/v1/players/:userId/pet  -> { userId, displayName, pet: <name> | "off" | null (never chosen), owned: [<name>],
//                                          pets: [{ name, label, givenNow }] }
//   PUT /admin/v1/players/:userId/pet    { pet: <name> | "off", reason? } -> { userId, pet, changed, requestId } (audited when it changed)
// [2026-11-01] A pet staff give is owned (entitlement pet_<name>, as a bought one): the player keeps it after switching with `!pet`,
// which brings out owned pets only. "off" takes nothing away from what they own.

function PetCatalog(): Array<{ name: string; label: string; givenNow: boolean }> {
    return Object.entries(PETS).map(([name, label]) => ({ name, label, givenNow: PETS_GIVEN_NOW.has(name) }));
}

async function FindAccount(req: Request, res: Response): Promise<LauncherAccountRecord | undefined> {
    const Account = await GetRepositories().launcherAccounts.findByUserId(String(req.params.userId ?? ""));
    if (Account === undefined) res.status(404).json({ error: { code: "NOT_FOUND", message: "Player not found." } });
    return Account;
}

export async function GetPlayerPet(req: Request, res: Response): Promise<void> {
    const Account = await FindAccount(req, res);
    if (Account === undefined) return;
    const Held = ((await GetRepositories().entitlements.findByUserId(Account.userId))?.entitlements ?? []).map((Entry) => Entry.name);
    res.json({ userId: Account.userId, displayName: Account.displayName, pet: NormalizePetChoice(Account.petChoice) ?? null,
        owned: OwnedPets(NormalizePetChoice(Account.petChoice), Held), pets: PetCatalog() });
}

export async function SetPlayerPet(req: Request, res: Response): Promise<void> {
    const Actor = (req as any).AdminAuth.account as LauncherAccountRecord;
    const Pet = NormalizePetChoice(req.body?.pet);
    const Reason = typeof req.body?.reason === "string" ? req.body.reason.replace(/[\r\n\t]/g, " ").trim().slice(0, 300) : "";
    if (Pet === undefined) {
        res.status(400).json({ error: { code: "ADMIN_VALIDATION", message: `Send pet: one of ${[...Object.keys(PETS), PET_OFF].join(", ")}.` } });
        return;
    }
    const Account = await FindAccount(req, res);
    if (Account === undefined) return;
    const Before = NormalizePetChoice(Account.petChoice) ?? null;
    const Changed = Before !== Pet;
    const RequestId = crypto.randomUUID();
    if (Pet !== PET_OFF) await GetRepositories().entitlements.grantIfMissing(Account.userId, PetEntitlementName(Pet), 0, null, undefined);
    if (Changed) {
        await GetRepositories().launcherAccounts.setPetChoice(Account.userId, Pet);
        await GetRepositories().admin.appendAudit({
            id: crypto.randomUUID(),
            actorUserId: Actor.userId,
            targetUserId: Account.userId,
            action: Pet === PET_OFF ? "player.pet.off" : "player.pet.set",
            oldState: { pet: Before },
            newState: { pet: Pet },
            ...(Reason !== "" ? { reason: Reason } : {}),
            ip: req.ip ?? "unknown",
            requestId: RequestId,
            createdAt: new Date().toISOString()
        });
    }
    res.json({ userId: Account.userId, pet: Pet, changed: Changed, requestId: RequestId });
}
