/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { checkGameFiles, checkHostsFile, cleanGameFiles, onGameFilesProgress, type GameFilesReport, type HostsReport } from "../api/tauri";
import { sanitizeError } from "../lib/sanitize";
import { HostsFixSteps, HostsLines } from "./HostsWarning";
import { AlertIcon, ShieldIcon } from "./icons";

const SHOWN = 8;

function megabytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * [2026-10-20] Library: the game folder against the signed list of a clean install. Check reads names and sizes (also run when the page opens); Full check hashes every file; Clean up moves
 * other projects' files into MysticParadox-Removed (nothing is deleted), removes config lines pointing at other servers (a copy is
 * kept) and repairs our runtime. Play and Start realm run the same check.
 * [2026-10-28] Players may choose Dauntless 2.1.1, or a folder other projects changed: the scan says first which Dauntless the folder
 * holds (launch/game_build.rs): 1.14.7, a later release (then that is all it says: every file of it differs), or a changed game
 * program. The buttons are Scan and Full scan.
 */
export function GameFilesCard({ style }: { style?: CSSProperties }) {
  const [report, setReport] = useState<GameFilesReport | null>(null);
  const [hosts, setHosts] = useState<HostsReport | null>(null);
  const [busy, setBusy] = useState<"check" | "full" | "clean" | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);

  const run = useCallback(async (kind: "check" | "full" | "clean") => {
    setBusy(kind);
    setError(null);
    setProgress(null);
    try {
      const next = kind === "clean" ? await cleanGameFiles() : await checkGameFiles(kind === "full");
      if (mounted.current) setReport(next);
      // [2026-10-20] The hosts file, read again with every check (reported only: changing it needs an administrator).
      void checkHostsFile().then((found) => { if (mounted.current) setHosts(found); }).catch(() => {});
    } catch (failure) {
      if (mounted.current) setError(sanitizeError(typeof failure === "string" ? failure : failure instanceof Error ? failure.message : undefined));
    } finally {
      if (mounted.current) {
        setBusy(null);
        setProgress(null);
      }
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void run("check");
    const unlisten = onGameFilesProgress((next) => { if (mounted.current) setProgress(next); });
    return () => {
      mounted.current = false;
      void unlisten.then((stop) => stop()).catch(() => {});
    };
  }, [run]);

  const scan = report?.scan;
  const build = report?.build ?? null;
  // Another release: its files are all "missing or changed", so only the version is said.
  const otherVersion = build?.verdict === "otherVersion";
  const extras = otherVersion ? [] : scan?.extras ?? [];
  const damaged = otherVersion ? [] : [...(scan?.missing ?? []), ...(scan?.wrongSize ?? []), ...(scan?.modified ?? [])];
  const configs = report?.configIssues ?? [];
  const canClean = !otherVersion && (extras.length > 0 || configs.some((issue) => !issue.backup));
  const versionBad = otherVersion || build?.verdict === "changed";
  const tone = !report ? "" : versionBad ? " bad" : !report.available ? "" : damaged.length > 0 || extras.length > 0 ? " warn" : " good";
  const files = !report
    ? "Scanning your game folder…"
    : !report.available
      ? "The list of clean game files isn't available right now, so the files weren't checked."
      : damaged.length > 0
        ? `${damaged.length} game file${damaged.length === 1 ? " is" : "s are"} missing or changed. Reinstall the game to fix ${damaged.length === 1 ? "it" : "them"}.`
        : extras.length > 0
          ? `${extras.length} file${extras.length === 1 ? "" : "s"} from other projects or mods ${extras.length === 1 ? "is" : "are"} in your game folder. Play and hosting wait until you clean up.`
          : `Your game folder is clean (${scan?.checkedFiles ?? 0} game files checked${report.full ? " and hashed" : ""}).`;
  // The version first: "Dauntless 1.14.7 (build 647472). Your game folder is clean (...)", or what is wrong with it.
  const summary = !build || !report
    ? files
    : otherVersion
      ? build.summary
      : build.verdict === "expected"
        ? `Dauntless ${build.version ?? "1.14.7"}${build.changelist ? ` (build ${build.changelist})` : ""}. ${files}`
        : `${build.summary} ${files}`;
  const versionChip = !build
    ? null
    : build.verdict === "expected"
      ? { tone: "good", text: `Dauntless ${build.version ?? "1.14.7"}` }
      : build.verdict === "otherVersion"
        ? { tone: "bad", text: build.version && build.version !== "2.x" ? `Dauntless ${build.version}` : "Wrong version" }
        : build.verdict === "changed"
          ? { tone: "bad", text: "Game changed" }
          : { tone: "warn", text: "Version unknown" };

  return (
    <section className="glass card reveal" style={style} aria-label="Game version and files">
      <div className="section">
        <div className="section-row">
          <div className="section-head">
            <div className={`section-icon${tone}`}>{tone === " warn" || tone === " bad" ? <AlertIcon /> : <ShieldIcon />}</div>
            <div className="min-w-0">
              <h3 className="section-title">Game version and files</h3>
              <p className="section-desc" role="status">{summary}</p>
            </div>
          </div>
          <div className="section-actions">
            {versionChip && <span className={`chip ${versionChip.tone}`} data-testid="game-version">{versionChip.text}</span>}
            {canClean && (
              <button type="button" className="btn btn-primary" disabled={busy != null} onClick={() => void run("clean")}>
                {busy === "clean" ? <><span className="spinner" aria-hidden="true" />Cleaning up…</> : "Clean up"}
              </button>
            )}
            <button type="button" className="btn btn-secondary" disabled={busy != null} onClick={() => void run("check")}>
              {busy === "check" ? <><span className="spinner" aria-hidden="true" />Scanning…</> : "Scan"}
            </button>
            <button type="button" className="btn btn-secondary" disabled={busy != null} onClick={() => void run("full")}
              title="Hashes every game file (16 GB) to find files other projects changed: takes a few minutes.">
              {busy === "full" ? <><span className="spinner" aria-hidden="true" />{progress ? `Hashing ${progress.done} / ${progress.total}` : "Hashing…"}</> : "Full scan"}
            </button>
          </div>
        </div>
        {error && <p className="feedback bad" role="alert">{error}</p>}
        {extras.length > 0 && (
          <ul className="file-list" aria-label="Files from other projects">
            {extras.slice(0, SHOWN).map((extra) => (
              <li key={extra.path}><span className="mono">{extra.path}{extra.isDir ? "\\" : ""}</span> <span className="dim">{megabytes(extra.bytes)}</span></li>
            ))}
            {extras.length > SHOWN && <li className="dim">and {extras.length - SHOWN} more</li>}
          </ul>
        )}
        {damaged.length > 0 && (
          <ul className="file-list" aria-label="Missing or changed game files">
            {damaged.slice(0, SHOWN).map((path) => <li key={path} className="mono">{path}</li>)}
            {damaged.length > SHOWN && <li className="dim">and {damaged.length - SHOWN} more</li>}
          </ul>
        )}
        {configs.length > 0 && (
          <ul className="file-list" aria-label="Settings and mods from other launchers">
            {configs.map((issue) => (
              <li key={issue.file}>
                <span className="mono">{issue.file}</span>: {issue.lines.join(", ")}
                {issue.wholeFile
                  ? issue.backup ? <span className="dim"> (moved aside as {issue.backup})</span> : <span className="dim"> (moved aside at the next Play or Clean up)</span>
                  : issue.backup ? <span className="dim"> (removed; a copy is in {issue.backup})</span> : <span className="dim"> (removed at the next Play or Clean up)</span>}
              </li>
            ))}
          </ul>
        )}
        {hosts && hosts.overrides.length > 0 && (
          <>
            <p className="feedback bad" role="alert">
              Your Windows hosts file sends {hosts.overrides.length === 1 ? "a name" : `${hosts.overrides.length} names`} we use somewhere
              else, so you may not reach our servers or the co-op relay. Only an administrator can change it:
            </p>
            <HostsLines report={hosts} />
            <HostsFixSteps path={hosts.path} />
          </>
        )}
        {report?.moved?.folder && (
          <p className="feedback ok" role="status">
            Moved {report.moved.moved.length} item{report.moved.moved.length === 1 ? "" : "s"} to <span className="mono">{report.moved.folder}</span>. Nothing was deleted.
          </p>
        )}
        {report?.moved && report.moved.failed.length > 0 && (
          <p className="feedback bad" role="alert">Couldn't move {report.moved.failed.join(", ")}: close any program using {report.moved.failed.length === 1 ? "it" : "them"} and try again.</p>
        )}
        {report?.runtimeError && <p className="feedback bad" role="alert">{sanitizeError(report.runtimeError)}</p>}
        <p className="note with-icon"><ShieldIcon />Only the game's own files and the Mystic Paradox runtime belong here. Files from other projects, script loaders and mods, and the Game.ini other launchers leave behind, are moved aside, never deleted.</p>
      </div>
    </section>
  );
}
