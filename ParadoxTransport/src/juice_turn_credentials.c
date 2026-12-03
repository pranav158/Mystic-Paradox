/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// See juice_turn_credentials.h. Uses libjuice 1.7.4's own agent structures and lock (third_party/libjuice-1.7.4/src, MPL-2.0); the
// library's sources are not modified.

#include "juice_turn_credentials.h"

#include "../third_party/libjuice-1.7.4/src/agent.h"
#include "../third_party/libjuice-1.7.4/src/conn.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static char *copy_string(const char *value) {
	size_t length = strlen(value) + 1;
	char *copy = malloc(length);
	if (copy)
		memcpy(copy, value, length);
	return copy;
}

int mystic_juice_set_turn_credentials(juice_agent_t *agent, const char *username, const char *password) {
	if (!agent || !username || !password || strlen(username) >= STUN_MAX_USERNAME_LEN ||
	    strlen(password) >= STUN_MAX_PASSWORD_LEN)
		return -1;

	conn_lock(agent);
	int updated = 0;
	for (int i = 0; i < agent->config.turn_servers_count; ++i) {
		juice_turn_server_t *server = agent->config.turn_servers + i;
		char *new_username = copy_string(username);
		char *new_password = copy_string(password);
		if (!new_username || !new_password) {
			free(new_username);
			free(new_password);
			conn_unlock(agent);
			return -1;
		}
		// Each TURN entry points at its server's password (agent.c, relay registration): move the entries of this server first.
		const char *old_password = server->password;
		for (int e = 0; e < agent->entries_count; ++e) {
			agent_stun_entry_t *entry = agent->entries + e;
			if (entry->turn && entry->turn->password == old_password) {
				snprintf(entry->turn->credentials.username, STUN_MAX_USERNAME_LEN, "%s", username);
				entry->turn->password = new_password;
				++updated;
			}
		}
		free((void *)server->username);
		free((void *)server->password);
		server->username = new_username;
		server->password = new_password;
	}
	conn_unlock(agent);
	return updated;
}
