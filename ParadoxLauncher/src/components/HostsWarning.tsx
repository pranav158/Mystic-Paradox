/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import { useCallback, useEffect, useState } from "react";
import { checkHostsFile, type HostsReport } from "../api/tauri";
import { Button } from "./Button";
import { Modal } from "./Modal";

// [2026-10-20] The Windows hosts file can send our server's name, or the co-op relay's, somewhere else (lines left by other
// projects' launchers or old guides). Any user can read it, so the launcher looks once per run and warns; only an administrator can
// change it, so the launcher says how and never edits it. Closing the warning hides it for the rest of this run, unless the lines
// change.

/** The lines the player closed the warning for in this run. */
let closedFor = "";

/** Pure: one string per set of lines, so a new or changed line shows the warning again. */
export function hostsSignature(report: HostsReport | null | undefined): string {
  return (report?.overrides ?? []).map((found) => `${found.line}:${found.text}`).join("|");
}

/** The found lines, as a list. */
export function HostsLines({ report }: { report: HostsReport }) {
  return (
    <ul className="file-list" aria-label="Hosts file lines">
      {report.overrides.map((found) => (
        <li key={`${found.line}:${found.host}`}>
          <span className="mono">{found.text}</span> <span className="dim">(line {found.line}: sends {found.host} to {found.address})</span>
        </li>
      ))}
    </ul>
  );
}

/** How to remove the lines (the file needs an administrator). */
export function HostsFixSteps({ path }: { path: string }) {
  return (
    <ol className="modal-points">
      <li>Open Notepad as administrator: search Notepad in the Start menu, right-click it, Run as administrator.</li>
      <li>In Notepad, open <span className="mono">{path}</span> (choose "All files" to see it).</li>
      <li>Delete the lines above, or put <span className="mono">#</span> at their start, then save.</li>
      <li>Come back and press Check again.</li>
    </ol>
  );
}

export function HostsWarning() {
  const [report, setReport] = useState<HostsReport | null>(null);
  const [checking, setChecking] = useState(false);
  const [copied, setCopied] = useState(false);
  const [closed, setClosed] = useState(closedFor);

  const read = useCallback(async () => {
    setChecking(true);
    try {
      setReport(await checkHostsFile());
    } catch {
      // A check that cannot run says nothing: the warning is advice, not a gate.
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void read();
  }, [read]);

  const signature = hostsSignature(report);
  if (!report || signature === "" || signature === closed) return null;

  const close = () => {
    closedFor = signature;
    setClosed(signature);
  };
  const copyPath = async () => {
    try {
      await navigator.clipboard.writeText(report.path);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  const count = report.overrides.length;

  return (
    <Modal
      title="Your hosts file redirects Mystic Paradox"
      tone="danger"
      onClose={close}
      footer={(
        <div className="modal-actions">
          <Button variant="ghost" onClick={() => void copyPath()}>{copied ? "Path copied" : "Copy file path"}</Button>
          <Button variant="ghost" onClick={() => void read()} loading={checking} loadingLabel="Checking…">Check again</Button>
          <Button onClick={close}>Close</Button>
        </div>
      )}
    >
      <p className="modal-lead">
        Windows' hosts file sends {count === 1 ? "a name" : `${count} names`} the launcher and the game use somewhere else. Another
        project's launcher or an old guide usually leaves such lines behind. While {count === 1 ? "it is" : "they are"} there, you may
        not reach our servers or the co-op relay.
      </p>
      <HostsLines report={report} />
      <HostsFixSteps path={report.path} />
    </Modal>
  );
}
