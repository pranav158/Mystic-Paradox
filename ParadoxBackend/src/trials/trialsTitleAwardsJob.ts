/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { ParseTrialsRotationMinutes } from "../../../shared/hunt-manifest";
import { GetPackDeliveries, IsPackTargetOnline } from "../controllers/adminPacks";
import { logger } from "../logger";
import { GetRepositories } from "../persistence";
import { ParseTrialsTitleDifficulties, StartTrialsTitleAwards, TrialsTitleAwards } from "./trialsTitleAwards";

// [2026-10-30] The Trials title awards on the real stores: the week's runs from the Trials store, the titles through the pack deliveries
// (source staff, queued by system:trials, so they show on the Packs page and in the ledger like any grant).

/** Starts the weekly Trials title awards (server.ts); returns the stop function. */
export function StartTrialsTitleAwardsJob(): () => void {
    const Difficulties = ParseTrialsTitleDifficulties(process.env.TRIALS_TITLE_DIFFICULTIES);
    const Awards = new TrialsTitleAwards({
        now: () => Date.now(),
        rotationMinutes: () => ParseTrialsRotationMinutes(process.env.TRIALS_ROTATION_MINUTES, logger),
        difficulties: () => Difficulties,
        listTrial: (trialRow, limit) => GetRepositories().trialsRuns.listTrial(trialRow, limit),
        queue: (input) => GetPackDeliveries().queue({ userId: input.userId, source: "staff", lines: input.lines, name: input.name,
            reason: input.reason, actor: "system:trials", deliveryId: input.deliveryId, runId: input.runId }),
        deliverNow: async (userId) => {
            await GetPackDeliveries().deliverPendingFor(userId);
        },
        isOnline: (userId) => IsPackTargetOnline(userId)
    });
    logger.info(Difficulties.length === 0
        ? "[TrialsTitles] weekly Trials title awards off (TRIALS_TITLE_DIFFICULTIES=off)"
        : `[TrialsTitles] weekly Trials title awards on for ${Difficulties.join(", ")}: the solo boards of each ended week pay their titles`);
    return Difficulties.length === 0 ? () => {} : StartTrialsTitleAwards(Awards);
}
