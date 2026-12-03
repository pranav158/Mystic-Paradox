/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import { useEffect, useRef, useState } from "react";
import { runConnectionCheck } from "../api/tauri";
import type { ConnectionCheckReport, ConnectionCheckStatus } from "../api/types";
import { sanitizeError } from "../lib/sanitize";
import { AlertIcon, CheckIcon, CloseIcon, InfoIcon, RefreshIcon, ShieldIcon } from "./icons";

// [2026-10-22] Settings: the connection check (src-tauri/src/launch/connection_check.rs). It reads the common causes of
// "can't connect" (the Windows clock, our server, the co-op relay, Windows Firewall, our game files, the hosts file) and
// reports them; it changes nothing. Each run is written to connection-check.log, which Upload logs sends.
// [2026-10-28] Shown only in Home's Diagnostics popup (Settings no longer repeats it), laid out for it: a summary line with the server's latency and Run again, then one row per check
// (its mark, name and detail, the verdict on the right), then where the result was saved.

const STATUS_CHIP: Record<ConnectionCheckStatus, { tone: string; label: string }> = {
  ok: { tone: "good", label: "OK" },
  warn: { tone: "warn", label: "Check" },
  problem: { tone: "bad", label: "Problem" },
  unknown: { tone: "", label: "Unknown" },
};

const STATUS_MARK: Record<ConnectionCheckStatus, typeof CheckIcon> = {
  ok: CheckIcon,
  warn: AlertIcon,
  problem: CloseIcon,
  unknown: InfoIcon,
};

type CheckState =
  | { status: "idle" }
  | { status: "running"; last: ConnectionCheckReport | null }
  | { status: "done"; report: ConnectionCheckReport }
  | { status: "error"; message: string };

function checkedClock(iso: string): string | null {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? null : at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** [2026-10-23] `autoRun`: the check starts as the section appears (Home's Diagnostics popup). */
export function ConnectionCheckSection({ autoRun = false }: { autoRun?: boolean } = {}) {
  const [check, setCheck] = useState<CheckState>({ status: "idle" });
  const autoRunStarted = useRef(false);
  useEffect(() => {
    if (!autoRun || autoRunStarted.current) return;
    autoRunStarted.current = true;
    void handleRun();
  }, [autoRun]);

  async function handleRun(): Promise<void> {
    setCheck((before) => ({ status: "running", last: before.status === "done" ? before.report : null }));
    try {
      setCheck({ status: "done", report: await runConnectionCheck() });
    } catch (error) {
      setCheck({ status: "error", message: sanitizeError(error instanceof Error ? error.message : String(error)) });
    }
  }

  // While a second run goes, the first run's rows stay (dimmed) so the popup does not jump.
  const report = check.status === "done" ? check.report : check.status === "running" ? check.last : null;
  const running = check.status === "running";
  const problems = report ? report.items.filter((item) => item.status === "problem").length : 0;
  const warnings = report ? report.items.filter((item) => item.status === "warn").length : 0;
  const tone = running || !report ? "idle" : problems > 0 ? "bad" : warnings > 0 ? "warn" : "good";
  const title = running
    ? "Checking your connection…"
    : check.status === "error"
      ? "The check could not run"
      : !report
        ? "Not checked yet"
        : problems > 0
          ? `${problems} problem${problems === 1 ? "" : "s"} found${warnings > 0 ? `, ${warnings} to check` : ""}`
          : warnings > 0
            ? `No problem found, ${warnings} to check`
            : "Everything looks fine";
  const clock = report && !running ? checkedClock(report.checkedAt) : null;
  const subtitle = running
    ? "This takes a few seconds. Nothing on this PC is changed."
    : check.status === "error"
      ? check.message
      : clock
        ? `Checked at ${clock}. Nothing on this PC was changed.`
        : "Looks for the usual reasons a connection fails. Nothing on this PC is changed.";
  const latency = report?.latencyMs ?? null;

  return (
    <div className="diag" data-tone={tone} aria-busy={running}>
      <div className="diag-summary">
        <div className="diag-summary-mark" aria-hidden="true">
          {running ? <span className="spinner" /> : tone === "bad" ? <CloseIcon /> : tone === "warn" ? <AlertIcon /> : tone === "good" ? <CheckIcon /> : <ShieldIcon />}
        </div>
        <div className="diag-summary-copy">
          <p className="diag-summary-title" role="status">{title}</p>
          <p className="diag-summary-sub" role={check.status === "error" ? "alert" : undefined}>{subtitle}</p>
        </div>
        {/* The server's latency: half the quickest TCP round trip. */}
        {/* [2026-10-29] While the check runs, three dots pulse where the number goes (no dash, and no "ms" beside them). */}
        <div className="diag-latency" data-empty={!running && latency === null} data-measuring={running} title="Latency to the Mystic Paradox server">
          <span className="diag-latency-value">
            {running
              ? <span className="diag-dots" role="img" aria-label="Measuring"><i /><i /><i /></span>
              : <>{latency === null ? "—" : latency}<small>ms</small></>}
          </span>
          <span className="diag-latency-label">Latency</span>
        </div>
        <button type="button" className="btn btn-secondary btn-sm diag-run" onClick={() => void handleRun()} disabled={running}>
          <RefreshIcon />{report || check.status === "error" ? "Run again" : "Run check"}
        </button>
      </div>

      {report && (
        <ul className="diag-list" aria-live="polite">
          {report.items.map((item) => {
            const chip = STATUS_CHIP[item.status] ?? STATUS_CHIP.unknown;
            const Mark = STATUS_MARK[item.status] ?? InfoIcon;
            return (
              <li key={item.id} className="diag-row" data-status={item.status}>
                <span className={`diag-mark ${chip.tone}`.trim()} aria-hidden="true"><Mark /></span>
                <div className="diag-copy">
                  <div className="diag-label">{item.label}</div>
                  <div className="diag-detail">{item.detail}</div>
                </div>
                <span className={`chip ${chip.tone}`.trim()}>{chip.label}</span>
              </li>
            );
          })}
        </ul>
      )}

      {report && !running && (
        <p className="note diag-foot">
          {report.logFile ? "Saved to connection-check.log; Upload logs sends it." : "The result could not be saved to the log."}
        </p>
      )}
    </div>
  );
}
