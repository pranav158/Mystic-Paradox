/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
#pragma once

#include <juice/juice.h>

#ifdef __cplusplus
extern "C" {
#endif

// [2026-10-17] Replaces the TURN username and password of a libjuice agent, also while it runs. libjuice 1.7.4 copies the TURN
// credentials when gathering starts and reuses them for every Refresh, CreatePermission and ChannelBind request of the allocation, and
// it has no call to change them; a relay credential that expires therefore ends the relayed path a few minutes later. This sets the new
// pair on the agent's TURN servers and on every TURN entry they created, under the agent's own lock, so the next request of each
// allocation authenticates with it. Built into the libjuice static library (libjuice.vcxproj), next to the library's own sources.
// Returns the number of TURN entries updated (0 before gathering), or -1 on bad arguments or allocation failure.
int mystic_juice_set_turn_credentials(juice_agent_t *agent, const char *username, const char *password);

#ifdef __cplusplus
}
#endif
