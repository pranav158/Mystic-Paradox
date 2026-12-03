/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import { useEffect, useRef } from "react";
import type { ServerView } from "../api/tauri";
import { useAuth } from "../auth/AuthContext";
import { useServer } from "./ServerContext";
import { realmNameForUsername } from "./serverNames";

/**
 * [2026-10-26] Pure: the realm to use instead of the official server: the player's own realm (named
 * after their username), else the first realm in the list; undefined while there is none (the own realm is created a few seconds
 * after sign-in, and the list is read again then).
 */
export function realmInsteadOfOfficial(servers: readonly ServerView[], username: string | null | undefined): ServerView | undefined {
  const own = username ? realmNameForUsername(username) : "";
  const realms = servers.filter((server) => server.kind === "paradox_realm");
  return realms.find((server) => own !== "" && server.realmName === own) ?? realms[0];
}

/** While the official server is selected, selects the realm above (once per realm; a refusal, for example while a game runs, is retried on the next change). */
export function useOwnRealmSelection(): void {
  const { ready, servers, selected, select } = useServer();
  const { account } = useAuth();
  const tried = useRef<string | null>(null);
  const username = account && !account.needsUsername ? account.displayName ?? null : null;
  useEffect(() => {
    if (!ready || selected?.kind !== "official" || !account) return;
    const target = realmInsteadOfOfficial(servers, username);
    if (!target || tried.current === target.id) return;
    tried.current = target.id;
    void select(target.id).catch(() => {
      tried.current = null;
    });
  }, [ready, servers, selected, account, username, select]);
}
