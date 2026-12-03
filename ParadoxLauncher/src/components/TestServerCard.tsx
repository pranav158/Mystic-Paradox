/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import { useState, type CSSProperties } from "react";
import { setTestServer } from "../api/tauri";
import { usePolicy } from "../policy/PolicyContext";
import { sanitizeError } from "../lib/sanitize";
import { useTestServer } from "../lib/testServer";
import { ServersIcon } from "./icons";

/**
 * [2026-10-19] Settings: the test server. Offered by the main server to staff, admins and the test-channel accounts (policy
 * `testServer.offered`), and always shown while this run is on the test server (to go back). Switching restarts the launcher;
 * the test server keeps its own sign-in and its own copy of the account, and progress there is not kept.
 */
export function TestServerCard({ style }: { style?: CSSProperties }) {
  const { available, active, fellBack } = useTestServer();
  const { policy } = usePolicy();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  if (!available || (!active && !fellBack && policy?.testServer?.offered !== true)) return null;

  async function toggle(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      // [2026-10-26] After a startup fallback the switch is still on: this turns it off (no restart; this run is already on the live server).
      await setTestServer(fellBack ? false : !active);
      if (fellBack) {
        setBusy(false);
        setError(null);
        setDone(true);
        return;
      }
      // The launcher restarts now; nothing else to do here.
    } catch (failure) {
      setError(sanitizeError(failure instanceof Error ? failure.message : String(failure)));
      setBusy(false);
    }
  }

  return (
    <section className="glass card reveal" style={style} aria-label="Test server">
      <div className="section">
        <div className="section-row">
          <div className="section-head">
            <div className={`section-icon${active ? " warn" : ""}`}><ServersIcon /></div>
            <div>
              <h2 className="section-title">Test server</h2>
              <p className="section-desc">
                {fellBack && !done
                  ? "The test server did not answer when the launcher started, so you are on the live server now. The next start tries the test server again, unless you turn it off here."
                  : done ? "The test server is off. You stay on the live server." : active
                  ? "You are on the test server: new backend code is tried here before it reaches everyone. Progress here is not kept."
                  : "For staff: play on the test server, where new backend code is tried first. It has its own copy of your account (ask the owner to copy it), and progress there is not kept."}
                {" "}Switching restarts the launcher; close the game and stop hosting first.
              </p>
              {error && <p className="feedback bad" role="alert">{error}</p>}
            </div>
          </div>
          <div className="section-actions" hidden={done}>
            <button type="button" className={`btn ${active ? "btn-primary" : "btn-secondary"}`} onClick={() => void toggle()} disabled={busy}>
              {busy ? <><span className="spinner" aria-hidden="true" />{fellBack ? "Saving…" : "Restarting…"}</> : fellBack && !done ? "Turn the test server off" : active ? "Back to the main server" : "Use the test server"}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
