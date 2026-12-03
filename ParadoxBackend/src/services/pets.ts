/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { Request, Response, Router } from "express";
import { logger } from "../logger";
import { GetRepositories } from "../persistence";

// [2026-10-28] Player pets. The game runtime switches on the game's own pet system in the city hub (ParadoxRuntime/Pets.cpp):
// each player there has a pet that follows them. A player picks it with `!pet <name>` in any chat room (`!pet` lists them, `!pet off`
// hides it); the choice is stored on the account. The hub reads its players' choices (GET /mystic/v1/pets?accounts=a,b) and changes
// a pet within seconds. No choice = the default pet. The names here and the runtime's catalog (Pets.cpp) must match.

// [2026-10-30] "disable pet command and dont give everyone pet for free we will lock it behind quest": `!pet` is not a command
// while this is off (the line is ordinary chat) and the game runtime gives no pets (Pets.cpp kPetsLocked); stored choices are kept.
// [2026-10-31] "add a manager give pet option": staff set or take away one player's pet (PUT /admin/v1/players/:id/pet,
// controllers/adminPets.ts). While pets are locked the runtime (0.2.285+) gives a pet only to an account with a stored choice; the quest
// will store the same choice.
// [2026-11-01] "add !pet command again but it should only spawn owned pet ... !pet bunny or !pet springbunny or !pet off ... it
// should not grant any other pet": `!pet` is a command again, for the pets the account owns only (OwnedPets): `!pet` lists them and
// the choices, `!pet <name>` brings out an owned one, `!pet off` hides it. It never gives a pet.
export const PET_COMMAND_ON = true;

export const PET_OFF = "off";

/** Every pet a player may pick, with the name the chat shows. */
export const PETS: Readonly<Record<string, string>> = {
    bunny: "Pufflehop",
    springbunny: "Spring Pufflehop",
    max: "Max the dog",
    bruna: "Bruna the dog",
    firbuddle: "Firbuddle",
    riftstalker: "Mini Riftstalker",
    koshai: "Mini Koshai",
    embermane: "Mini Embermane",
    gnasher: "Mini Gnasher",
    hellion: "Mini Hellion",
    charrogg: "Mini Charrogg",
};

// The pets the game runtime gives now (Pets.cpp kOnlyBunnies, owner 29 Oct: "bunny and spring bunny, keep both"): another choice is
// stored as it is and gets the bunny until the runtime gives it.
export const PETS_GIVEN_NOW: ReadonlySet<string> = new Set(["bunny", "springbunny"]);

// [2026-11-01] "add bunny in store and make it featured for 3k plat normal bunny pet not spring bunny": a pet bought in the
// Platinum store is a permanent entitlement, granted in the same transaction as the Platinum debit (store.ts). An account with no
// stored choice gets the pet its entitlement names; a stored choice (the manager's, later the quest's) still wins, "off" included.
// Owning a pet is that entitlement, pet_<name>, for every pet: the store grants it, and so does the manager when staff give a pet.
export const PET_ENTITLEMENTS: Readonly<Record<string, string>> =
    Object.fromEntries(Object.keys(PETS).map((name) => [PetEntitlementName(name), name]));

export function PetEntitlementName(pet: string): string {
    return `pet_${pet}`;
}

/**
 * The pets an account owns, in the catalogue's order: those its entitlements name, and the one stored as its pet (staff gave pets
 * before 1 Nov by storing the choice alone; such a pet is recorded as owned the first time its player switches away from it).
 */
export function OwnedPets(storedChoice: string | undefined, entitlementNames: Iterable<string>): string[] {
    const owned = new Set<string>();
    for (const name of entitlementNames) {
        if (Object.prototype.hasOwnProperty.call(PET_ENTITLEMENTS, name)) owned.add(PET_ENTITLEMENTS[name]);
    }
    if (storedChoice !== undefined && storedChoice !== PET_OFF) owned.add(storedChoice);
    return Object.keys(PETS).filter((name) => owned.has(name));
}

/**
 * [2026-11-01] A bought pet comes out at
 * once: the purchase stores it as the account's pet, also over a pet staff set before. Called after the purchase succeeded; a failed
 * store is logged and never undoes the purchase (the entitlement stays, and staff can set the pet from the manager).
 */
export async function ChooseBoughtPet(accountId: string, entitlementNames: readonly string[],
    setChoice: (accountId: string, choice: string) => Promise<void> = DefaultPetDeps().setChoice): Promise<string | undefined> {
    const pet = entitlementNames.map((name) => Object.prototype.hasOwnProperty.call(PET_ENTITLEMENTS, name) ? PET_ENTITLEMENTS[name] : undefined)
        .find((name) => name !== undefined);
    if (pet === undefined) return undefined;
    try {
        await setChoice(accountId, pet);
        logger.info(`[Pets] ${accountId} bought ${pet}: now their pet`);
        return pet;
    } catch (error) {
        logger.warn(`[Pets] ${accountId} bought ${pet} but storing it as their pet failed: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
    }
}

/** The pet an account has: its stored choice, else the pet a bought entitlement gives, else undefined (none while pets are locked). */
export async function ResolvePetChoice(storedChoice: unknown, ownedEntitlements: () => Promise<Iterable<string>>): Promise<string | undefined> {
    const stored = NormalizePetChoice(storedChoice);
    if (stored !== undefined) return stored;
    for (const name of await ownedEntitlements()) {
        if (Object.prototype.hasOwnProperty.call(PET_ENTITLEMENTS, name)) return PET_ENTITLEMENTS[name];
    }
    return undefined;
}

const PET_COMMAND = /^!pets?\b\s*(\S*)\s*$/i;
const ACCOUNT_ID = /^[A-Za-z0-9-]{1,64}$/;
const MAX_ACCOUNTS = 32;

/** A stored choice as the hub should use it: a known pet, "off", or undefined (the default pet). */
export function NormalizePetChoice(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const name = value.trim().toLowerCase();
    return name === PET_OFF || Object.prototype.hasOwnProperty.call(PETS, name) ? name : undefined;
}

function Label(choice: string | undefined): string {
    return choice === undefined || choice === PET_OFF ? "no pet" : PETS[choice];
}

export interface PetCommandDeps {
    /** The account's stored choice (a pet name or "off"), undefined when none. */
    getStored: (accountId: string) => Promise<string | undefined>;
    /** The names of the account's entitlements. */
    getEntitlements: (accountId: string) => Promise<string[]>;
    setChoice: (accountId: string, choice: string) => Promise<void>;
    /** Records that the account owns a pet (its entitlement, pet_<name>). */
    grantPet: (accountId: string, pet: string) => Promise<void>;
}

function DefaultPetDeps(): PetCommandDeps {
    return {
        getStored: async (accountId) => NormalizePetChoice((await GetRepositories().launcherAccounts.findByUserId(accountId))?.petChoice),
        getEntitlements: async (accountId) => ((await GetRepositories().entitlements.findByUserId(accountId))?.entitlements ?? [])
            .map((entry) => entry.name),
        setChoice: (accountId, choice) => GetRepositories().launcherAccounts.setPetChoice(accountId, choice),
        grantPet: async (accountId, pet) => {
            await GetRepositories().entitlements.grantIfMissing(accountId, PetEntitlementName(pet), 0, null, undefined);
        },
    };
}

/** The pet the city hub should give an account (GET /mystic/v1/pets): its stored choice, else the pet it bought. */
async function ResolvedPetOf(accountId: string, deps: PetCommandDeps = DefaultPetDeps()): Promise<string | undefined> {
    return ResolvePetChoice(await deps.getStored(accountId), () => deps.getEntitlements(accountId));
}

/**
 * The line to post for a `!pet` command (in the player's name, into the room it was typed in), "" to post nothing, or undefined when
 * `body` is not that command. Only the account's own pets can be brought out; the command never gives a pet.
 */
export async function HandlePetCommand(accountId: string, body: string, deps: PetCommandDeps = DefaultPetDeps(),
    enabled: boolean = PET_COMMAND_ON): Promise<string | undefined> {
    if (!enabled) return undefined;
    const match = PET_COMMAND.exec(body.trim());
    if (match === null) return undefined;
    try {
        const asked = match[1].toLowerCase();
        const stored = await deps.getStored(accountId);
        const entitlements = await deps.getEntitlements(accountId);
        const owned = OwnedPets(stored, entitlements);
        const yours = owned.length > 0 ? owned.map((name) => `${name} (${PETS[name]})`).join(", ") : "none yet";
        const choices = [...owned, PET_OFF].map((name) => `!pet ${name}`).join(" | ");
        if (asked === "") {
            if (owned.length === 0) return "[Pet] You have no pet yet. The Pufflehop is in the Store (Featured).";
            const current = await ResolvePetChoice(stored, async () => entitlements);
            return `[Pet] Out now: ${Label(current)}. Your pets: ${yours}. Choose: ${choices}`;
        }
        if (asked === PET_OFF) {
            await deps.setChoice(accountId, PET_OFF);
            logger.info(`[ChatCommand] !pet from ${accountId}: off`);
            return "[Pet] Pet hidden. !pet <name> brings it back.";
        }
        const choice = NormalizePetChoice(asked);
        if (choice === undefined) return `[Pet] No pet called that. Your pets: ${yours}.`;
        if (!owned.includes(choice)) return `[Pet] You do not have the ${PETS[choice]}. Your pets: ${yours}.`;
        // A pet staff gave before 1 Nov is owned only as the stored choice: record it before switching away, so it stays owned.
        if (stored !== undefined && stored !== PET_OFF && stored !== choice && !entitlements.includes(PetEntitlementName(stored))) {
            await deps.grantPet(accountId, stored);
        }
        await deps.setChoice(accountId, choice);
        logger.info(`[ChatCommand] !pet from ${accountId}: ${choice}`);
        return `[Pet] ${PETS[choice]} joins you in Ramsgate.`;
    } catch (error) {
        logger.warn(`[ChatCommand] !pet from ${accountId} failed: ${error instanceof Error ? error.message : String(error)}`);
        return "";
    }
}

/** The hub's read: one "<account>=<pet>" line per named account that has a pet or chose "off" (the others get none while pets are locked). */
export function PetsRouter(getChoice: (accountId: string) => Promise<string | undefined> = (accountId) => ResolvedPetOf(accountId)): Router {
    const router = Router();
    router.get("/mystic/v1/pets", async (req: Request, res: Response) => {
        res.setHeader("Cache-Control", "no-store");
        const raw = typeof req.query.accounts === "string" ? req.query.accounts : "";
        const accounts = [...new Set(raw.split(",").map((id) => id.trim()).filter((id) => ACCOUNT_ID.test(id)))];
        if (accounts.length === 0 || accounts.length > MAX_ACCOUNTS) {
            res.status(400).json({ errorCode: "PETS_ACCOUNTS_INVALID", errorMessage: `1 to ${MAX_ACCOUNTS} account ids, comma-separated` });
            return;
        }
        try {
            const lines: string[] = [];
            for (const accountId of accounts) {
                const choice = await getChoice(accountId);
                if (choice !== undefined) lines.push(`${accountId}=${choice}`);
            }
            res.status(200).type("text/plain; charset=utf-8").send(lines.join("\n"));
        } catch (error) {
            logger.warn(`[Pets] read failed: ${error instanceof Error ? error.message : String(error)}`);
            res.status(503).end();
        }
    });
    return router;
}
