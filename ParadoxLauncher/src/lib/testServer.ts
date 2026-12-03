/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import { useSyncExternalStore } from "react";
import { testServerStatus, type TestServerStatus } from "../api/tauri";

// [2026-10-19] The launcher's "Test server" switch (src-tauri/src/auth/test_server.rs): whether this build has a test server and
// whether this run talks to it. Fixed for the whole run (switching restarts the launcher), so it is asked once and kept.

let status: TestServerStatus = { available: false, active: false, fellBack: false };
let asked = false;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!asked) {
    asked = true;
    // A launcher without the command (or a failed call) has no test server.
    testServerStatus()
      .then((answer) => {
        status = { available: answer?.available === true, active: answer?.active === true, fellBack: answer?.fellBack === true };
        listeners.forEach((notify) => notify());
      })
      .catch(() => {});
  }
  return () => {
    listeners.delete(listener);
  };
}

export function useTestServer(): TestServerStatus {
  return useSyncExternalStore(subscribe, () => status, () => status);
}
