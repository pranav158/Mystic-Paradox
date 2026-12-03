/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { checkInstalledFiles, type InstalledFileCheck as FileCheck, type InstalledFilesReport, type InstalledFileStatus } from "../api/tauri";
import { Button } from "./Button";
import { Modal } from "./Modal";
import { BuildIcon } from "./icons";

// [2026-10-15] About -> "Check this build". The launcher runs it once at startup, in the background (startPublicBuildCheckAtStartup,
// called by the app shell); the result is kept for this session, and Check again runs it again. Nothing is changed on this PC.
// [2026-10-28] About shows a one-line card (the result in a sentence and a chip); the files and Check again are in a popup. The files
// are verified against the server's signed release for the account's channel and its runtime feed (commands/provenance.rs): each
// must be the exact file the server lists, and the latest.

const STATUS: Record<InstalledFileStatus, { text: string; tone: string }> = {
  verified: { text: "Verified", tone: "good" },
  updateReady: { text: "Update ready", tone: "warn" },
  differs: { text: "Not verified", tone: "bad" },
  notListed: { text: "Not in release", tone: "" },
  missing: { text: "Not installed", tone: "" },
  unavailable: { text: "Not checked", tone: "warn" },
};

// ---- the session's check: one store shared by the startup run and every About page -----------------------------------

interface CheckStore {
  status: "idle" | "checking" | "done" | "failed";
  report: InstalledFilesReport | null;
}

let store: CheckStore = { status: "idle", report: null };
const listeners = new Set<() => void>();

function publish(next: CheckStore) {
  store = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function current(): CheckStore {
  return store;
}

let inFlight: Promise<void> | null = null;

/** Runs the check now (a second call while one runs joins it). The last report stays until a new one arrives. */
export function runPublicBuildCheck(): Promise<void> {
  if (inFlight) return inFlight;
  publish({ status: "checking", report: store.report });
  inFlight = checkInstalledFiles()
    .then((report) => publish({ status: "done", report }))
    .catch(() => publish({ status: "failed", report: store.report }))
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

/** Called once when the launcher starts: the check runs in the background, unless it already ran this session. */
export function startPublicBuildCheckAtStartup(): void {
  if (store.status === "idle") void runPublicBuildCheck();
}

// ---- one file -------------------------------------------------------------------------------------------------------

function short(hash?: string | null): string {
  return hash ? `${hash.slice(0, 12)}…${hash.slice(-6)}` : "—";
}

function Row({ file }: { file: FileCheck }) {
  const status = STATUS[file.status] ?? STATUS.unavailable;
  // The server's hash is shown when it is not the installed one.
  const showExpected = file.expectedSha256 && file.status !== "verified";
  return (
    <li className="build-check-row" data-status={file.status}>
      <div className="build-check-head">
        <div className="build-check-title">
          <span className="build-check-name">{file.label}</span>
          <span className="sub">{file.name}{file.release ? ` · ${file.release}` : ""}</span>
        </div>
        <span className={`chip ${status.tone}`.trim()}>{status.text}</span>
      </div>
      <p className="section-desc">{file.note}</p>
      <dl className="build-check-hashes">
        <dt>Installed</dt>
        <dd title={file.installedSha256 ?? undefined}><code>{short(file.installedSha256)}</code></dd>
        {showExpected && (
          <>
            <dt>Server</dt>
            <dd title={file.expectedSha256 ?? undefined}><code>{short(file.expectedSha256)}</code></dd>
          </>
        )}
      </dl>
    </li>
  );
}

/** The result in a sentence and a chip, for the card. Files the channel's release does not include are not counted. */
function summarize(status: CheckStore["status"], report: InstalledFilesReport | null): { text: string; chip: string; tone: string } {
  if (!report) {
    if (status === "checking") return { text: "Checking this launcher and its files with the server…", chip: "Checking…", tone: "" };
    if (status === "failed") return { text: "The check could not run.", chip: "Not checked", tone: "warn" };
    return { text: "Not checked yet.", chip: "Not checked", tone: "" };
  }
  const files = report.files.filter((file) => file.status !== "notListed");
  const count = (wanted: InstalledFileStatus) => files.filter((file) => file.status === wanted).length;
  const total = files.length;
  const verified = count("verified");
  const differs = count("differs");
  const updates = count("updateReady");
  const plural = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
  if (differs > 0) {
    return { text: `${differs} of ${total} files ${differs === 1 ? "is" : "are"} not what the server lists.`, chip: "Not verified", tone: "bad" };
  }
  if (updates > 0) {
    return { text: `An update is ready for ${plural(updates)}: Play installs ${updates === 1 ? "it" : "them"}.`, chip: "Update ready", tone: "warn" };
  }
  if (total > 0 && verified === total) {
    return { text: `Verified by the server: all ${total} files are correct and up to date.`, chip: "Verified", tone: "good" };
  }
  if (count("unavailable") === total) {
    return { text: "The server's release could not be read: sign in, or check your connection.", chip: "Not checked", tone: "warn" };
  }
  return { text: `${verified} of ${total} files verified by the server.`, chip: "Partly checked", tone: "warn" };
}

export function PublicBuildCheck() {
  const { status, report } = useSyncExternalStore(subscribe, current);
  const [open, setOpen] = useState(false);
  const busy = status === "checking";
  const summary = summarize(status, report);

  // [2026-10-28] The startup run can come before sign-in, when the server's release cannot be read yet: About checks again then.
  useEffect(() => {
    const last = current();
    if (last.status !== "checking" && last.report?.files.some((file) => file.status === "unavailable")) void runPublicBuildCheck();
  }, []);

  function openResults() {
    setOpen(true);
    // Nothing to show yet (the startup check did not run or failed): the popup checks as it opens.
    if (!report && !busy) void runPublicBuildCheck();
  }

  // [2026-10-16] The header is the section row every other card uses (icon, title and description, the button on the
  // right). [2026-10-28] Its description is the result; the details open in a popup.
  return (
    <>
      <div className="section">
        <div className="section-row">
          <div className="section-head">
            <div className="section-icon"><BuildIcon /></div>
            <div className="min-w-0">
              <h2 className="section-title">Check this build</h2>
              <p className="section-desc" role="status">{summary.text}</p>
            </div>
          </div>
          <div className="section-actions">
            <span className={`chip ${summary.tone}`.trim()} data-testid="build-check-summary">{summary.chip}</span>
            <Button variant="secondary" onClick={openResults}>{report ? "View results" : "Check now"}</Button>
          </div>
        </div>
      </div>
      {open && (
        <Modal
          title="Check this build"
          size="wide"
          onClose={() => setOpen(false)}
          footer={(
            <>
              <Button variant="ghost" loading={busy} loadingLabel="Checking…" onClick={() => void runPublicBuildCheck()}>
                Check again
              </Button>
              <Button variant="secondary" onClick={() => setOpen(false)}>Close</Button>
            </>
          )}
        >
          <p>
            This launcher and the runtime files in your game folder are checked against the server&apos;s signed release
            {report?.channel ? ` for the ${report.channel} channel` : ""}: each file must be the exact one the server lists, and the
            latest. It runs when the launcher starts and when you press Check again. Nothing is changed.
          </p>
          {status === "failed" && <p className="feedback bad" role="alert">The check could not run. Try again.</p>}
          {busy && !report && <p className="feedback" role="status">Checking…</p>}
          {report && (
            <ul className="build-check-list" aria-label="Build check results" data-busy={busy}>
              {report.files.map((file) => <Row key={file.name} file={file} />)}
            </ul>
          )}
        </Modal>
      )}
    </>
  );
}
