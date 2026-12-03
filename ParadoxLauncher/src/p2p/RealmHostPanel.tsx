import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { useAuth } from "../auth/AuthContext";
import { Button } from "../components/Button";
import { DownloadProgress } from "../components/DownloadProgress";
import { Modal } from "../components/Modal";
import { RealmTrustNote } from "../components/RealmTrustNote";
import { PlayerAvatar } from "../components/PlayerAvatar";
import { TextField } from "../components/TextField";
import { AccountIcon, AlertIcon, BanIcon, CoopIcon, InboxIcon, InfoIcon, PlayersIcon, ServersIcon, ShieldIcon, UserPlusIcon } from "../components/icons";
import { formatClock, formatDuration, formatWhen } from "../lib/sessions";
import { listServers } from "../api/tauri";
import { useServer } from "../servers/ServerContext";
import { realmLabelForUsername, realmNameForUsername } from "../servers/serverNames";
import {
  realmHostApproveRequest,
  realmHostBan,
  realmHostCancelInvite,
  realmHostCreate,
  realmHostDenyRequest,
  realmHostInvitePlayer,
  realmHostJoinRequests,
  realmHostKick,
  realmHostPeople,
  realmHostSetJoinPolicy,
  realmHostSetListed,
  realmHostSetLimits,
  realmHostStart,
  realmHostStatus,
  realmHostRestart,
  realmHostStop,
  realmHostUnban,
  type RealmHostBan,
  type RealmHostPlayer,
  type RealmHostState,
  type RealmHostStatus,
  type RealmJoinPolicy,
  type RealmJoinRequest,
  type RealmPeople,
  type RealmPerson,
} from "./realmHostApi";
import {
  EMPTY_DRAFT,
  LIMIT_RANGES,
  describeAfk,
  describeRoute,
  describeWhere,
  draftFromCapacity,
  formatMiB,
  fraction,
  huntName,
  memoryTone,
  pagePeople,
  plural,
  prettify,
  validateLimits,
  PEOPLE_PAGE_SIZE,
  type LimitsDraft,
  type MeterTone,
} from "./realmHostModel";
import "./realmHost.css";

// [2026-10-14 realms hub design 6.2] "Host my realm": the host's controls for the official-account realm that runs on this
// PC. The backend only syncs progress; Ramsgate, Training and the hunts run here, and kick and ban are the host's. The
// launcher's native side does the work (src-tauri/src/p2p/realm.rs); this panel shows its status, polled every 5 s while
// the panel is on screen. SettingsTab-style loading: ServersTab picks up every src/p2p/*Panel.tsx, so a launcher without
// that folder has no hosting UI at all.

const POLL_MS = 5_000;
/** [2026-10-16] The allowed players and the unanswered invites change only by the host or an answer: read less often. */
const PEOPLE_POLL_MS = 30_000;

// [2026-10-15] Who may join. Allowlisted (invite-only) is the realm's default: others send a request.
// [2026-10-16] Three modes in one row, styled like the sidebar's items (the chosen one carries the same sliding indicator),
// in place of the dropdown: Solo (the host alone), Allowlisted (approved players), Public (anyone).
const JOIN_MODES: { policy: RealmJoinPolicy; label: string; detail: string; Icon: typeof AccountIcon }[] = [
  {
    policy: "SOLO",
    label: "Solo mode",
    detail: "Only you can enter. Others can't join or ask to, and see your realm as unavailable; players already inside stay until they leave.",
    Icon: AccountIcon,
  },
  {
    policy: "INVITE_ONLY",
    label: "Allowlisted mode",
    detail: "Players you approve can play. Others send a request, and you approve it under Join requests.",
    Icon: ShieldIcon,
  },
  { policy: "PUBLIC", label: "Public mode", detail: "Anyone signed in joins and plays without asking.", Icon: CoopIcon },
];

/** [2026-10-16] Who can join: the three modes, the chosen one marked as the sidebar marks its page; its line under the row. */
function JoinModes({ policy, disabled, onChoose }: {
  policy: RealmJoinPolicy | "";
  disabled: boolean;
  onChoose: (policy: RealmJoinPolicy) => void;
}) {
  const active = JOIN_MODES.findIndex((mode) => mode.policy === policy);
  return (
    <>
      <div className="rh-modes" role="group" aria-label="Who can join" style={{ "--mode-index": Math.max(active, 0) } as CSSProperties}>
        <span className="rh-mode-indicator" data-hidden={active < 0} aria-hidden="true" />
        {JOIN_MODES.map(({ policy: mode, label, Icon }) => (
          <button
            key={mode}
            type="button"
            className="rh-mode"
            aria-pressed={mode === policy}
            disabled={disabled}
            onClick={() => onChoose(mode)}
          >
            <Icon />
            {/* [2026-10-26] In the two-column settings the word "mode" is left out (the heading says Who can join), so the
                three buttons fit their column without cutting the names. */}
            <span>{label.replace(/ mode$/, "")}<span className="rh-mode-word"> mode</span></span>
          </button>
        ))}
      </div>
      {active >= 0 && <p className="rh-mode-detail">{JOIN_MODES[active].detail}</p>}
    </>
  );
}

// The native messages are written for the player and are shown as they are. They are not run through sanitizeError,
// which would turn an address or a path in them into "the update server" or "a game file".
function friendly(err: unknown): string {
  if (typeof err === "string" && err.trim()) return err.trim().slice(0, 400);
  if (err instanceof Error && err.message) return err.message.slice(0, 400);
  return "Something went wrong. Please try again.";
}

const STATE_CHIP: Record<RealmHostState, { label: string; tone: "" | "good" | "warn" | "live"; busy: boolean }> = {
  stopped: { label: "Stopped", tone: "", busy: false },
  starting: { label: "Starting…", tone: "live", busy: true },
  online: { label: "Online", tone: "good", busy: false },
  restarting: { label: "Restarting…", tone: "warn", busy: true },
  stopping: { label: "Stopping…", tone: "warn", busy: true },
};

function stateText(state: RealmHostState | null, uptime: string | null): string {
  switch (state) {
    case "starting": return "Starting Ramsgate on this PC…";
    case "online": return uptime ? `Online for ${uptime}.` : "Online.";
    case "restarting": return "Restarting Ramsgate…";
    case "stopping": return "Stopping the realm…";
    case "stopped": return "Your realm is offline. Start it to let your friends in.";
    default: return "Checking your realm…";
  }
}

function playerName(player: { displayName: string | null; accountId: string }): string {
  return player.displayName?.trim() || player.accountId;
}

// [2026-10-23] What a kick, a removal or a ban means, said where the host uses them.
const REALM_ONLY_NOTE =
  "Kicks, removals and bans apply to your realm only. The player keeps their account and progress and can still play in other realms.";

type Confirm =
  | { kind: "stop" }
  // [2026-10-26] Stop, then start again with the same limits.
  | { kind: "restart" }
  | { kind: "kick"; player: RealmHostPlayer }
  // [2026-10-23] A ban from the Players list (in the realm now) or the Allowed players list (offline too).
  | { kind: "ban"; player: RealmHostPlayer | RealmPerson }
  | { kind: "unban"; player: RealmHostBan }
  // [2026-10-16] Takes an allowed player off the list (the same backend action as a kick).
  | { kind: "remove"; player: RealmPerson };

function Meter({ label, text, ratio, tone }: { label: string; text: string; ratio: number; tone: MeterTone }) {
  const percent = Math.round(ratio * 100);
  return (
    <div className="rh-meter" data-tone={tone}>
      <div className="rh-meter-head">
        <span className="rh-meter-label">{label}</span>
        <span className="rh-meter-text">{text}</span>
      </div>
      <div className="rh-meter-track" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-valuetext={text}>
        <span className="rh-meter-fill" style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

function RealmHostCard({ style }: { style?: CSSProperties }) {
  const { account } = useAuth();
  const { selected: selectedServer, select: selectServer, sync: syncServers } = useServer();
  const selfId = account?.userId;
  const [status, setStatus] = useState<RealmHostStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [draft, setDraft] = useState<LimitsDraft>(EMPTY_DRAFT);
  const [dirty, setDirty] = useState(false);
  // [2026-10-14] When the status shown was read: the players list is only as current as this.
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  // The dialog on screen, read by an action that finishes after it was closed.
  const confirmRef = useRef<Confirm | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [banReason, setBanReason] = useState("");
  // [2026-10-23] The allowed players list: its search and page.
  const [memberQuery, setMemberQuery] = useState("");
  const [memberPage, setMemberPage] = useState(0);
  // [2026-10-26]
  const [dialog, setDialog] = useState<"requests" | "invite" | "allowed" | "bans" | null>(null);
  // [2026-10-15] Join requests (read with the status), the add-by-username field and the policy's choice.
  const [requests, setRequests] = useState<RealmJoinRequest[]>([]);
  // The list's own read error, and the error of an approve or deny (kept apart: a refresh must not clear the latter).
  const [requestsError, setRequestsError] = useState<string | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [addName, setAddName] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [addDone, setAddDone] = useState<string | null>(null);
  // [2026-10-16] The native notice an action already showed in its own section (Invite a player): not repeated at the top.
  const [noticeShownInline, setNoticeShownInline] = useState<string | null>(null);
  // [2026-10-16] The allowed players and the unanswered invites, with the list's own read error and a cancel's error.
  const [people, setPeople] = useState<RealmPeople | null>(null);
  const [peopleError, setPeopleError] = useState<string | null>(null);
  const [inviteError, setInviteError] = useState<string | null>(null);
  // [2026-10-16, owner] Creating the realm: who may join from the start (Allowlisted by default) and a refusal shown in place.
  const [createPolicy, setCreatePolicy] = useState<RealmJoinPolicy>("INVITE_ONLY");
  const [createError, setCreateError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  const dirtyRef = useRef(false);
  // Bumped when an action starts and again when it ends: a status read that began before the action finished can no
  // longer replace the answer the action returned.
  const epochRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // `force` puts the limits the native side reports into the form (after Start or Apply); otherwise edits are kept.
  const applyStatus = useCallback((next: RealmHostStatus, force = false) => {
    setStatus(next);
    setCheckedAt(Date.now());
    setStatusError(null);
    if (force) {
      dirtyRef.current = false;
      setDirty(false);
    }
    if (force || !dirtyRef.current) setDraft(draftFromCapacity(next.capacity));
  }, []);

  // [2026-10-15] The host's waiting players. A failed read is shown in the section, not in the status error.
  const loadRequests = useCallback(async () => {
    try {
      const next = await realmHostJoinRequests();
      if (!mountedRef.current) return;
      setRequests(next.requests);
      setRequestsError(next.error);
    } catch (err) {
      if (mountedRef.current) setRequestsError(friendly(err));
    }
  }, []);

  // [2026-10-16] The allowed players and the unanswered invites. A failed read is shown in the section.
  const loadPeople = useCallback(async () => {
    try {
      const next = await realmHostPeople();
      if (!mountedRef.current) return;
      setPeople(next);
      setPeopleError(next.error);
    } catch (err) {
      if (mountedRef.current) setPeopleError(friendly(err));
    }
  }, []);

  const poll = useCallback(async () => {
    const epoch = epochRef.current;
    let hasRealm = false;
    try {
      const next = await realmHostStatus();
      hasRealm = next.realm !== null;
      if (mountedRef.current && epoch === epochRef.current) applyStatus(next);
    } catch (err) {
      if (mountedRef.current && epoch === epochRef.current) setStatusError(friendly(err));
    }
    // [2026-10-15] The waiting players are read only for an account that has a realm (the list is not shown otherwise).
    if (hasRealm) void loadRequests();
  }, [applyStatus, loadRequests]);

  // Poll while the panel is on screen. Leaving the page unmounts it; a hidden window (minimised) pauses it too, and
  // coming back reads the status at once.
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = () => {
      if (timer !== undefined) return;
      void poll();
      timer = setInterval(() => void poll(), POLL_MS);
    };
    const stop = () => {
      if (timer === undefined) return;
      clearInterval(timer);
      timer = undefined;
    };
    const onVisibility = () => (document.visibilityState === "hidden" ? stop() : start());
    if (document.visibilityState !== "hidden") start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      stop();
    };
  }, [poll]);

  // [2026-10-16] The people lists, once the realm is known and then every 30 s (and after each action that changes them).
  const hasRealm = status?.realm != null;
  useEffect(() => {
    if (!hasRealm) return;
    void loadPeople();
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden") void loadPeople();
    }, PEOPLE_POLL_MS);
    return () => clearInterval(timer);
  }, [hasRealm, loadPeople]);

  // One action at a time. A refusal is shown where the player pressed the button. Resolves with the status the action
  // answered, or null when the call itself failed (the failure is shown already).
  const run = useCallback(async (
    key: string,
    work: () => Promise<RealmHostStatus>,
    options: { force?: boolean; onError?: (message: string) => void } = {},
  ): Promise<RealmHostStatus | null> => {
    if (busyRef.current) return null;
    busyRef.current = true;
    epochRef.current += 1;
    setBusy(key);
    setActionError(null);
    try {
      const next = await work();
      if (mountedRef.current) applyStatus(next, options.force);
      return next;
    } catch (err) {
      if (mountedRef.current) (options.onError ?? setActionError)(friendly(err));
      return null;
    } finally {
      epochRef.current += 1;
      busyRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  }, [applyStatus]);

  const editLimit = (field: keyof LimitsDraft, value: string) => {
    dirtyRef.current = true;
    setDirty(true);
    setDraft((current) => ({ ...current, [field]: value }));
  };

  const resetLimits = () => {
    dirtyRef.current = false;
    setDirty(false);
    if (status) setDraft(draftFromCapacity(status.capacity));
  };

  const check = validateLimits(draft);
  const state = status?.state ?? null;
  const working = busy != null;
  // [2026-10-16, owner] A realm is named after its host's username ("mysticfox", shown as "MysticFox's Realm"). Until the account
  // has one, the card offers to create it; an account with no username yet (its placeholder is the account id) cannot.
  const noRealm = status?.noRealm === true && status.realm == null;
  const username = account?.needsUsername ? "" : (account?.displayName ?? "").trim();
  const ownRealmName = realmNameForUsername(username);
  const ownLabel = realmLabelForUsername(username);

  // [2026-10-19] The host plays on their own realm: once it is created, and at a start while the official server is
  // selected, it becomes the selected server. Before, a host started the realm, went to Realms to choose it and was refused
  // because the realm's servers were running, so had to stop the realm, switch and start it again. Best effort: the player can
  // still choose it on the Realms page.
  const selectOwnRealm = async (realmName: string) => {
    try {
      const list = await listServers();
      syncServers(list);
      const own = list.find((server) => server.kind === "paradox_realm" && server.realmName === realmName);
      if (own && !own.selected) await selectServer(own.id);
    } catch {
      // A game running or a launch being prepared: the selection stays as it is.
    }
  };

  const createRealm = async () => {
    setCreateError(null);
    const answer = await run("create", () => realmHostCreate(createPolicy), { onError: setCreateError });
    if (!answer || !mountedRef.current) return;
    if (answer.noticeKind === "error") {
      setCreateError(answer.notice ?? "The launcher refused the request.");
      setNoticeShownInline(answer.notice);
      return;
    }
    const created = answer.realm?.name ?? ownRealmName;
    if (created) await selectOwnRealm(created);
  };

  const startRealm = async () => {
    if (!check.limits || state !== "stopped" || noRealm) return;
    const limits = check.limits;
    const realmName = status?.realm?.name;
    if (realmName && selectedServer?.kind === "official") await selectOwnRealm(realmName);
    void run("start", () => realmHostStart(limits), { force: true });
  };

  const applyLimits = () => {
    if (!check.limits || state !== "online") return;
    const limits = check.limits;
    void run("limits", () => realmHostSetLimits(limits), { force: true });
  };

  const openConfirm = (next: Confirm) => {
    confirmRef.current = next;
    setConfirm(next);
    setConfirmError(null);
    setBanReason("");
  };
  const closeConfirm = () => {
    confirmRef.current = null;
    setConfirm(null);
  };

  // Runs a confirmed action. The dialog closes when it worked. A refusal comes back as the status's error notice (the
  // launcher does not reject the call), so the dialog stays open and says why; a failed call is shown in it too.
  // [2026-10-29] A stop or restart goes on when its dialog is closed while it runs: a failed call then shows on the page.
  const confirmAction = async () => {
    if (!confirm) return;
    const target = confirm;
    setConfirmError(null);
    const onError = (message: string) => (confirmRef.current === target ? setConfirmError(message) : setActionError(message));
    let answer: RealmHostStatus | null;
    if (confirm.kind === "stop") {
      answer = await run("stop", () => realmHostStop(), { onError });
    } else if (confirm.kind === "restart") {
      answer = await run("restart", () => realmHostRestart(), { onError });
    } else if (confirm.kind === "kick" || confirm.kind === "remove") {
      const id = confirm.player.accountId;
      // [2026-10-21] A kick's reason (optional) is shown to the player; removing an offline member gives none.
      const reason = confirm.kind === "kick" ? banReason.trim() : "";
      answer = await run(`kick:${id}`, () => realmHostKick(id, reason === "" ? null : reason), { onError });
    } else if (confirm.kind === "unban") {
      const id = confirm.player.accountId;
      answer = await run(`unban:${id}`, () => realmHostUnban(id), { onError });
    } else {
      const id = confirm.player.accountId;
      const reason = banReason.trim();
      answer = await run(`ban:${id}`, () => realmHostBan(id, reason === "" ? null : reason), { onError });
    }
    if (!answer || !mountedRef.current) return;
    // A stop or restart that went wrong leaves the realm in the state the page shows, with the notice saying why.
    const realmAction = confirm.kind === "stop" || confirm.kind === "restart";
    if (!realmAction && answer.noticeKind === "error") {
      setConfirmError(answer.notice ?? "The launcher refused the request.");
      return;
    }
    if (confirmRef.current === target) closeConfirm();
    if (!realmAction) void loadPeople();
  };

  // [2026-10-15] Approve or deny a waiting player. A refusal comes back as the status's error notice, shown in the section.
  const decideRequest = async (player: RealmJoinRequest, approve: boolean) => {
    setRequestError(null);
    const id = player.accountId;
    const answer = await run(
      `${approve ? "approve" : "deny"}:${id}`,
      () => (approve ? realmHostApproveRequest(id) : realmHostDenyRequest(id)),
      { onError: setRequestError },
    );
    if (answer && answer.noticeKind === "error") setRequestError(answer.notice ?? "The launcher refused the request.");
    void loadRequests();
    void loadPeople();
  };

  // [2026-10-16] Invites a player by username. The native notice names them ("Invite sent to <name>. ..."); a player who had
  // asked to join is let in at once ("<name> can join your realm.").
  const invitePlayer = async () => {
    const username = addName.trim();
    setAddDone(null);
    if (username === "") {
      setAddError("Enter the player's username.");
      return;
    }
    setAddError(null);
    const answer = await run("add", () => realmHostInvitePlayer(username), { onError: setAddError });
    if (!answer || !mountedRef.current) return;
    if (answer.noticeKind === "error") {
      setAddError(answer.notice ?? "The launcher refused the request.");
      return;
    }
    setAddDone(answer.notice ?? `Invite sent to ${username}.`);
    setNoticeShownInline(answer.notice);
    setAddName("");
    void loadRequests();
    void loadPeople();
  };

  // [2026-10-16] Withdraws an unanswered invite. A refusal is shown in the section.
  const cancelInvite = async (person: RealmPerson) => {
    setInviteError(null);
    const id = person.accountId;
    const answer = await run(`cancel:${id}`, () => realmHostCancelInvite(id), { onError: setInviteError });
    if (!answer || !mountedRef.current) return;
    if (answer.noticeKind === "error") setInviteError(answer.notice ?? "The launcher refused the request.");
    else setNoticeShownInline(answer.notice);
    void loadPeople();
  };

  const changeJoinPolicy = (policy: RealmJoinPolicy) => {
    if (!realm || policy === realm.joinPolicy) return;
    void run("policy", () => realmHostSetJoinPolicy(policy));
  };

  const chip = state ? STATE_CHIP[state] : null;
  const realm = status?.realm ?? null;
  const uptime = state === "online" && status?.hub?.startedAt ? formatDuration(status.hub.startedAt, null) : null;
  const iconTone = state === "online" ? " good" : state === "restarting" || state === "stopping" ? " warn" : "";
  const limitsLocked = !status || working || (state !== "stopped" && state !== "online");
  const players = status?.players ?? [];
  const bans = status?.bans ?? [];
  const capacity = status?.capacity ?? null;
  const showPlayers = state != null && state !== "stopped";
  const serverRows: { key: string; label: string; state: string; players: number }[] = [];
  if (status?.hub) serverRows.push({ key: status.hub.sessionId, label: "Ramsgate", state: status.hub.state, players: status.hub.players });
  if (status?.training) serverRows.push({ key: status.training.sessionId, label: "Training", state: status.training.state, players: status.training.players });
  for (const hunt of status?.hunts ?? []) serverRows.push({ key: hunt.sessionId, label: huntName(hunt.huntId), state: hunt.state, players: hunt.players });

  let headerButton;
  if (state === "stopped" || state == null) {
    headerButton = (
      <Button onClick={() => void startRealm()} disabled={state == null || !check.limits || working || noRealm} loading={busy === "start"} loadingLabel="Starting…">
        Start realm
      </Button>
    );
  } else {
    headerButton = (
      <>
        <Button
          variant="secondary"
          onClick={() => openConfirm({ kind: "restart" })}
          disabled={working || (state !== "online" && state !== "restarting")}
          loading={busy === "restart"}
          loadingLabel="Restarting…"
        >
          Restart realm
        </Button>
        <Button
          variant="danger"
          onClick={() => openConfirm({ kind: "stop" })}
          disabled={working}
          loading={state === "stopping" && busy !== "restart"}
          loadingLabel="Stopping…"
        >
          Stop realm
        </Button>
      </>
    );
  }

  // [2026-10-16] The allowed players and the unanswered invites.
  const members = people?.members ?? [];
  const invites = people?.invites ?? [];
  const memberView = pagePeople(members, memberQuery, memberPage);
  // [2026-10-23] The Discord pictures the host's lists know, for the live players (whose list carries none).
  const knownAvatars = new Map<string, string>();
  for (const person of [...members, ...invites, ...requests, ...bans]) {
    if (person.avatarUrl) knownAvatars.set(person.accountId, person.avatarUrl);
  }
  const confirmBusy = busy != null && confirm != null;
  // [2026-10-29] A stop or restart runs on by itself, so its dialog can be closed while it runs (the header button keeps showing
  // it); a player action keeps its dialog until it answers.
  const realmConfirm = confirm?.kind === "stop" || confirm?.kind === "restart";
  const confirmLocked = confirmBusy && !realmConfirm;
  const confirmName = confirm && confirm.kind !== "stop" && confirm.kind !== "restart" ? playerName(confirm.player) : "";

  return (
    <section className="glass card reveal rh" style={style} aria-label="Host my realm">
      <div className="section">
        <div className="section-row">
          <div className="section-head">
            <div className={`section-icon${iconTone}`}><ServersIcon /></div>
            <div className="min-w-0">
              <h2 className="section-title rh-title">
                <span>Host my realm</span>
                {chip && (
                  <span className={`chip${chip.tone ? ` ${chip.tone}` : ""}`}>
                    {chip.busy ? <span className="spinner rh-chip-spinner" aria-hidden="true" /> : state === "online" ? <span className="dot pulse" aria-hidden="true" /> : null}
                    {chip.label}
                  </span>
                )}
                {state === "online" && realm && (
                  <span className={`chip ${realm.serving ? "good" : "warn"}`}>{realm.serving ? "Serving" : "Not serving yet"}</span>
                )}
              </h2>
              <p className="section-desc">
                {realm && <><span>{realm.name === ownRealmName && ownLabel ? ownLabel : realm.name}</span> · </>}
                {noRealm ? "You don't have a realm yet. Create it below." : stateText(state, uptime)}
              </p>
            </div>
          </div>
          <div className="section-actions">{headerButton}</div>
        </div>
        {/* [2026-10-26] The Settings co-op card is gone; what hosting costs is said here. */}
        <p className="note with-icon rh-hosting-note">
          <ShieldIcon />
          <span>
            Hosting runs Ramsgate, Training and hunts as extra Dauntless servers on this PC: expect several GB of memory, some processor
            and upload while a hunt is active. Players reach it through an encrypted relay that carries game traffic only, with their
            own Mystic Paradox accounts.
          </span>
        </p>
        <RealmTrustNote />
        {status?.notice && status.notice !== noticeShownInline && (
          // [2026-10-14] A refusal or failure is in the error style; a notice about the realm's own state is not. Both are
          // notices (role status), not failed calls: a failed call is the alert below.
          // [2026-10-16] Only the hub restart ("The realm hub stopped. Starting it again.") is a warning. Every other info
          // notice confirms an action (added, approved, denied, who can join), so it is not yellow while the realm is stopped.
          <p
            className="rh-notice"
            data-tone={status.noticeKind === "error" ? "bad" : state === "restarting" ? "warn" : "info"}
            data-kind={status.noticeKind}
            role="status"
          >
            {status.noticeKind === "error" || state === "restarting" ? <AlertIcon /> : <InfoIcon />}
            <span>{status.notice}</span>
          </p>
        )}
        {/* [2026-11-01] Start realm installs the runtime's files first: how far that download is. */}
        <DownloadProgress />
        {actionError && <p className="feedback bad" role="alert">{actionError}</p>}
        {statusError && <p className="feedback bad" role="alert">Couldn't read the realm status. {statusError}</p>}
        {!status && !statusError && <div className="loader-bar rh-loading" />}
      </div>

      {/* [2026-10-16, owner] Creating the realm, named after the username: no name to choose. Shown until the account has one. */}
      {noRealm && (
        <div className="section">
          <div className="rh-head">
            <h3 className="rh-heading">Create your realm</h3>
            <span className="rh-sub">Once, for this account.</span>
          </div>
          {ownRealmName ? (
            <p className="note with-icon">
              <InfoIcon />
              <span>
                Your realm is named after your username: <strong>{ownLabel}</strong>. Players add it by entering{" "}
                <strong>{username}</strong> under Realms, Join by username.
              </span>
            </p>
          ) : (
            <p className="note with-icon">
              <AlertIcon />
              <span>Set your username first: your realm is named after it.</span>
            </p>
          )}
          <JoinModes policy={createPolicy} disabled={working} onChoose={setCreatePolicy} />
          {createError && <p className="feedback bad" role="alert">{createError}</p>}
          <div className="rh-create-actions">
            <Button onClick={() => void createRealm()} disabled={working || !ownRealmName} loading={busy === "create"} loadingLabel="Creating…">
              Create realm
            </Button>
          </div>
        </div>
      )}

      {/* [2026-10-26] The people of the realm behind four buttons: each opens its list in a popup. Join requests carry the
          sidebar's count badge, so a waiting player is seen without opening anything. */}
      {realm && (
        <div className="section rh-people-bar">
          <div className="rh-head">
            <h3 className="rh-heading">Players</h3>
            <span className="rh-sub">Who may play in your realm. Each opens its list.</span>
          </div>
          {/* [2026-10-26] Four tiles: an icon, the name and the count. Join requests light up
              while someone waits. */}
          <div className="rh-people-grid" role="group" aria-label="Your realm's players">
            <button type="button" className="rh-people-button" data-tone="good" data-attention={requests.length > 0} onClick={() => setDialog("requests")}>
              <span className="rh-tile-icon" aria-hidden="true"><InboxIcon /></span>
              <span className="rh-tile-label">Join requests</span>
              <span className="rh-tile-count">{requests.length}<span className="sr-only"> waiting</span></span>
            </button>
            <button type="button" className="rh-people-button" onClick={() => setDialog("invite")}>
              <span className="rh-tile-icon" aria-hidden="true"><UserPlusIcon /></span>
              <span className="rh-tile-label">Invite a player</span>
              <span className="rh-tile-count">{invites.length}<span className="sr-only"> invited</span></span>
            </button>
            <button type="button" className="rh-people-button" onClick={() => setDialog("allowed")}>
              <span className="rh-tile-icon" aria-hidden="true"><PlayersIcon /></span>
              <span className="rh-tile-label">Allowed players</span>
              <span className="rh-tile-count">{members.length}<span className="sr-only"> allowed</span></span>
            </button>
            <button type="button" className="rh-people-button" data-tone="bad" data-attention={bans.length > 0} onClick={() => setDialog("bans")}>
              <span className="rh-tile-icon" aria-hidden="true"><BanIcon /></span>
              <span className="rh-tile-label">Banned</span>
              <span className="rh-tile-count">{bans.length}<span className="sr-only"> banned</span></span>
            </button>
          </div>
        </div>
      )}

      {/* [2026-10-26] The settings side by side: who can join, then the limits and the capacity. */}
      <div className="rh-grid">
        <div className="rh-col">
          {/* [2026-10-15] Who may join, the players waiting for approval, and adding a player by name. Shown once the realm exists. */}
          {realm && (
            <div className="section rh-listed-section">
              {/* [2026-10-22] Discover: off by default (a realm is created unlisted). A SOLO realm is never shown to others.
                  [2026-10-26] */}
              <div className="rh-listed">
                <div className="min-w-0">
                  <p className="rh-listed-title" id="rh-listed-label">Show my realm in Discover</p>
                  <p className="rh-sub">
                    {realm.joinPolicy === "SOLO"
                      ? "A realm in solo mode is not shown to others, even when this is on."
                      : "Players see it on their Realms page and can join or ask to join. Off: they join by your username only."}
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  className="switch"
                  aria-checked={realm.listed === true}
                  aria-labelledby="rh-listed-label"
                  disabled={working || realm.listed === undefined}
                  onClick={() => void run("listed", () => realmHostSetListed(realm.listed !== true))}
                />
              </div>
            </div>
          )}
          {realm && (
            <div className="section">
              <div className="rh-head">
                <h3 className="rh-heading">Who can join</h3>
                <span className="rh-sub">You can change this at any time.</span>
              </div>
              <JoinModes policy={realm.joinPolicy} disabled={working} onChoose={changeJoinPolicy} />
            </div>
          )}
        </div>
        <div className="rh-col">
          <div className="section">
            <div className="rh-head">
              <h3 className="rh-heading">Limits</h3>
              <span className="rh-sub">
                {state === "online"
                  ? "Max servers applies at once. Max players and AFK apply when Ramsgate next starts."
                  : "Used when you start the realm."}
              </span>
            </div>
            <div className="rh-limits">
              <TextField
                label="Max players"
                value={draft.maxPlayers}
                onChange={(event) => editLimit("maxPlayers", event.target.value)}
                error={status ? check.errors.maxPlayers : undefined}
                hint={`${LIMIT_RANGES.maxPlayers.min} to ${LIMIT_RANGES.maxPlayers.max} in the realm at once.`}
                disabled={limitsLocked}
                inputMode="numeric"
                maxLength={3}
                autoComplete="off"
                spellCheck={false}
              />
              <TextField
                label="Max servers"
                value={draft.maxServers}
                onChange={(event) => editLimit("maxServers", event.target.value)}
                error={status ? check.errors.maxServers : undefined}
                hint={`${LIMIT_RANGES.maxServers.min} to ${LIMIT_RANGES.maxServers.max}. Ramsgate, Training and each hunt count.`}
                disabled={limitsLocked}
                inputMode="numeric"
                maxLength={2}
                autoComplete="off"
                spellCheck={false}
              />
              <TextField
                label="AFK kick (seconds)"
                value={draft.afkSeconds}
                onChange={(event) => editLimit("afkSeconds", event.target.value)}
                placeholder="Default"
                error={status ? check.errors.afkSeconds : undefined}
                hint={describeAfk(draft.afkSeconds)}
                disabled={limitsLocked}
                inputMode="numeric"
                maxLength={4}
                autoComplete="off"
                spellCheck={false}
              />
            </div>
            {(state === "online" || dirty) && (
              <div className="server-actions">
                {state === "online" && (
                  <Button variant="secondary" size="sm" onClick={applyLimits} disabled={!dirty || !check.limits || working} loading={busy === "limits"} loadingLabel="Applying…">
                    Apply limits
                  </Button>
                )}
                {dirty && <Button variant="ghost" size="sm" onClick={resetLimits} disabled={working}>Reset</Button>}
              </div>
            )}
          </div>
          {capacity && (
            <div className="section">
              <div className="rh-head"><h3 className="rh-heading">Capacity</h3></div>
              <div className="rh-meters">
                <Meter
                  label="Servers in use"
                  text={`${capacity.activeServers} of ${capacity.maxServers}`}
                  ratio={fraction(capacity.activeServers, capacity.maxServers)}
                  tone={capacity.maxServers > 0 && capacity.activeServers >= capacity.maxServers ? "warn" : "ok"}
                />
                <Meter
                  label="Players"
                  text={`${players.length} of ${capacity.maxPlayers}`}
                  ratio={fraction(players.length, capacity.maxPlayers)}
                  tone={capacity.maxPlayers > 0 && players.length >= capacity.maxPlayers ? "warn" : "ok"}
                />
                <Meter
                  label="Free memory"
                  text={capacity.totalMemMiB > 0 ? `${formatMiB(capacity.freeMemMiB)} free of ${formatMiB(capacity.totalMemMiB)}` : "Unknown"}
                  ratio={capacity.totalMemMiB > 0 ? fraction(capacity.totalMemMiB - capacity.freeMemMiB, capacity.totalMemMiB) : 0}
                  tone={capacity.totalMemMiB > 0 ? memoryTone(capacity.freeMemMiB) : "ok"}
                />
              </div>
              {serverRows.length > 0 && (
                <dl className="kv rh-servers">
                  {serverRows.map((row) => (
                    <div className="rh-server" key={row.key}>
                      <dt>{row.label}</dt>
                      <dd>{prettify(row.state)} · {plural(row.players, "player")}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          )}
        </div>
      </div>

      {showPlayers && (
        <div className="section">
          <div className="rh-head">
            <div className="rh-head-main">
              <h3 className="rh-heading">Players</h3>
              <span className="chip">{capacity ? `${players.length} of ${capacity.maxPlayers}` : plural(players.length, "player")}</span>
            </div>
            {checkedAt != null && <span className="rh-sub">Read at {formatClock(checkedAt)}</span>}
          </div>
          {players.length > 0 && <p className="rh-sub rh-scope">{REALM_ONLY_NOTE}</p>}
          {players.length === 0 ? (
            <p className="note">Nobody is in your realm right now.</p>
          ) : (
            <ul className="rh-list">
              {players.map((player) => {
                const name = playerName(player);
                const route = describeRoute(player.route);
                const duration = player.since ? formatDuration(player.since, null) : null;
                const isSelf = selfId != null && player.accountId === selfId;
                return (
                  <li className="rh-row" key={`${player.accountId}:${player.where.sessionId}`}>
                    <div className="rh-who">
                      <div className="rh-name">
                        <PlayerAvatar className="avatar-sm" name={name} url={knownAvatars.get(player.accountId)} />
                        <span className="rh-name-text" title={player.accountId}>{name}</span>
                        {/* [2026-10-15] The host's own game is listed too (realm.rs host_player), so its row says so. */}
                        {isSelf && <span className="chip accent">You (host)</span>}
                      </div>
                      <div className="rh-meta">
                        <span className="chip live">{describeWhere(player.where)}</span>
                        {route && <span className="chip" title="Connection">{route}</span>}
                        {duration && <span className="rh-sub">{duration}</span>}
                      </div>
                    </div>
                    {!isSelf && (
                      <div className="rh-actions">
                        <Button variant="secondary" size="sm" disabled={working} onClick={() => openConfirm({ kind: "kick", player })}>Kick</Button>
                        <Button variant="danger" size="sm" disabled={working} onClick={() => openConfirm({ kind: "ban", player })}>Ban</Button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {dialog === "requests" && (
        <Modal title="Join requests" onClose={() => setDialog(null)}
          footer={<div className="modal-actions"><Button variant="ghost" onClick={() => setDialog(null)}>Close</Button></div>}>
          <div className="rh-dialog">
            {realm && (
              <div className="section">
                <div className="rh-head">
                  <div className="rh-head-main">
                    <h3 className="rh-heading">Join requests</h3>
                    {/* [2026-10-16] Heading counts are the number alone (the noun for screen readers); the colour marks what needs you. */}
                    {requests.length > 0 && <span className="chip warn">{requests.length}<span className="sr-only"> waiting</span></span>}
                  </div>
                  <Button variant="ghost" size="sm" onClick={() => void loadRequests()} disabled={working}>Refresh</Button>
                </div>
                {requests.length === 0 ? (
                  <p className="note">No pending requests.</p>
                ) : (
                  <ul className="rh-list">
                    {requests.map((player) => (
                      <li className="rh-row" key={player.accountId}>
                        <div className="rh-who">
                          <div className="rh-name"><PlayerAvatar className="avatar-sm" name={playerName(player)} url={player.avatarUrl} /><span className="rh-name-text" title={player.accountId}>{playerName(player)}</span></div>
                          <div className="rh-meta">
                            {player.at && <span className="rh-sub">Asked {formatWhen(player.at)}</span>}
                          </div>
                        </div>
                        <div className="rh-actions">
                          <Button
                            size="sm"
                            disabled={working}
                            loading={busy === `approve:${player.accountId}`}
                            loadingLabel="Approving…"
                            onClick={() => void decideRequest(player, true)}
                          >
                            Approve
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={working}
                            loading={busy === `deny:${player.accountId}`}
                            loadingLabel="Denying…"
                            onClick={() => void decideRequest(player, false)}
                          >
                            Deny
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
                {requestsError && <p className="feedback bad" role="alert">{requestsError}</p>}
                {requestError && <p className="feedback bad" role="alert">{requestError}</p>}
              </div>
            )}
          </div>
        </Modal>
      )}
      {dialog === "invite" && (
        <Modal title="Invite a player" onClose={() => setDialog(null)}
          footer={<div className="modal-actions"><Button variant="ghost" onClick={() => setDialog(null)}>Close</Button></div>}>
          <div className="rh-dialog">
            {realm && (
              <div className="section">
                <div className="rh-head">
                  <h3 className="rh-heading">Invite a player</h3>
                  <span className="rh-sub">They can join once they accept it in their launcher.</span>
                </div>
                <form
                  className="rh-add"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void invitePlayer();
                  }}
                >
                  <TextField
                    label="Username"
                    value={addName}
                    onChange={(event) => {
                      setAddName(event.target.value);
                      setAddDone(null);
                    }}
                    error={addError ?? undefined}
                    hint="Their launcher username. Letter case does not matter."
                    disabled={working}
                    maxLength={64}
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <Button type="submit" disabled={working || addName.trim() === ""} loading={busy === "add"} loadingLabel="Inviting…">
                    Invite
                  </Button>
                </form>
                {addDone && <p className="feedback ok" role="status">{addDone}</p>}
                {invites.length > 0 && (
                  <>
                    <div className="rh-head rh-subhead">
                      <div className="rh-head-main">
                        <h4 className="rh-subheading">Waiting for an answer</h4>
                        <span className="chip">{invites.length}<span className="sr-only"> invited</span></span>
                      </div>
                    </div>
                    <ul className="rh-list">
                      {invites.map((person) => (
                        <li className="rh-row" key={person.accountId}>
                          <div className="rh-who">
                            <div className="rh-name"><PlayerAvatar className="avatar-sm" name={playerName(person)} url={person.avatarUrl} /><span className="rh-name-text" title={person.accountId}>{playerName(person)}</span></div>
                            {person.at && <div className="rh-meta"><span className="rh-sub">Invited {formatWhen(person.at)}</span></div>}
                          </div>
                          <div className="rh-actions">
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={working}
                              loading={busy === `cancel:${person.accountId}`}
                              loadingLabel="Cancelling…"
                              onClick={() => void cancelInvite(person)}
                            >
                              Cancel invite
                            </Button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                {inviteError && <p className="feedback bad" role="alert">{inviteError}</p>}
              </div>
            )}
          </div>
        </Modal>
      )}
      {dialog === "allowed" && (
        <Modal title="Allowed players" onClose={() => setDialog(null)}
          footer={<div className="modal-actions"><Button variant="ghost" onClick={() => setDialog(null)}>Close</Button></div>}>
          <div className="rh-dialog">
            {/* [2026-10-16] Everyone who may join: invited players who accepted, approved requests, and earlier additions.
                [2026-10-23] Below the live sections, a page at a time with a search, and Ban beside Remove (in a Public realm a
                removed player could walk straight back in). */}
            {realm && (
              <div className="section">
                <div className="rh-head">
                  <div className="rh-head-main">
                    <h3 className="rh-heading">Allowed players</h3>
                    {members.length > 0 && <span className="chip">{members.length}<span className="sr-only"> allowed</span></span>}
                  </div>
                  <span className="rh-sub">They can join whenever your realm is online.</span>
                </div>
                <p className="note with-icon">
                  <InfoIcon />
                  <span>{REALM_ONLY_NOTE}</span>
                </p>
                {members.length > PEOPLE_PAGE_SIZE && (
                  <div className="rh-people-search">
                    <TextField
                      label="Search players"
                      value={memberQuery}
                      onChange={(event) => {
                        setMemberQuery(event.target.value);
                        setMemberPage(0);
                      }}
                      placeholder="Username"
                      autoComplete="off"
                      spellCheck={false}
                      maxLength={64}
                    />
                  </div>
                )}
                {people === null && !peopleError ? (
                  <div className="loader-bar rh-loading" />
                ) : members.length === 0 ? (
                  <p className="note">No one yet. Invite a player, or approve a join request.</p>
                ) : memberView.matches === 0 ? (
                  <p className="note">No allowed player matches "{memberQuery.trim()}".</p>
                ) : (
                  <ul className="rh-list">
                    {memberView.items.map((person) => (
                      <li className="rh-row" key={person.accountId}>
                        <div className="rh-who">
                          <div className="rh-name"><PlayerAvatar className="avatar-sm" name={playerName(person)} url={person.avatarUrl} /><span className="rh-name-text" title={person.accountId}>{playerName(person)}</span></div>
                          {person.at && <div className="rh-meta"><span className="rh-sub">Allowed {formatWhen(person.at)}</span></div>}
                        </div>
                        <div className="rh-actions">
                          <Button variant="secondary" size="sm" disabled={working} onClick={() => openConfirm({ kind: "remove", player: person })}>
                            Remove
                          </Button>
                          <Button variant="danger" size="sm" disabled={working} onClick={() => openConfirm({ kind: "ban", player: person })}>
                            Ban
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
                {memberView.pages > 1 && (
                  <div className="rh-pager">
                    <Button variant="ghost" size="sm" disabled={memberView.page === 0} onClick={() => setMemberPage(memberView.page - 1)}>Previous</Button>
                    <span className="rh-sub" aria-live="polite">Page {memberView.page + 1} of {memberView.pages}</span>
                    <Button variant="ghost" size="sm" disabled={memberView.page >= memberView.pages - 1} onClick={() => setMemberPage(memberView.page + 1)}>Next</Button>
                  </div>
                )}
                {peopleError && <p className="feedback bad" role="alert">Couldn't read your players. {peopleError}</p>}
              </div>
            )}
          </div>
        </Modal>
      )}
      {dialog === "bans" && (
        <Modal title="Banned players" onClose={() => setDialog(null)}
          footer={<div className="modal-actions"><Button variant="ghost" onClick={() => setDialog(null)}>Close</Button></div>}>
          <div className="rh-dialog">
            {(
              <div className="section">
                <div className="rh-head">
                  <div className="rh-head-main">
                    <h3 className="rh-heading">Banned players</h3>
                    {bans.length > 0 && <span className="chip bad">{bans.length}<span className="sr-only"> banned</span></span>}
                  </div>
                </div>
                {bans.length === 0 ? (
                  <p className="note">No one is banned.</p>
                ) : (
                  <ul className="rh-list">
                    {bans.map((ban) => (
                      <li className="rh-row" key={ban.accountId}>
                        <div className="rh-who">
                          <div className="rh-name"><PlayerAvatar className="avatar-sm" name={playerName(ban)} url={ban.avatarUrl} /><span className="rh-name-text" title={ban.accountId}>{playerName(ban)}</span></div>
                          <div className="rh-meta">
                            <span className="rh-sub">{ban.reason?.trim() ? `Reason: ${ban.reason.trim()}` : "No reason given"}</span>
                            {ban.at && <span className="rh-sub">{formatWhen(ban.at)}</span>}
                          </div>
                        </div>
                        <div className="rh-actions">
                          <Button variant="secondary" size="sm" disabled={working} loading={busy === `unban:${ban.accountId}`} loadingLabel="Unbanning…" onClick={() => openConfirm({ kind: "unban", player: ban })}>
                            Unban
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        </Modal>
      )}

      {confirm && (
        <Modal
          title={confirm.kind === "stop"
            ? "Stop your realm?"
            : confirm.kind === "restart" ? "Restart your realm?"
            : confirm.kind === "kick" ? `Kick ${confirmName}?`
              : confirm.kind === "remove" ? `Remove ${confirmName}?`
                : confirm.kind === "unban" ? `Unban ${confirmName}?` : `Ban ${confirmName}?`}
          tone={confirm.kind === "kick" || confirm.kind === "unban" || confirm.kind === "remove" || confirm.kind === "restart" ? "default" : "danger"}
          onClose={confirmLocked ? () => {} : closeConfirm}
          footer={(
            <div className="modal-actions">
              <Button variant="ghost" onClick={closeConfirm} disabled={confirmLocked}>
                {confirmBusy ? "Close" : confirm.kind === "stop" ? "Keep running" : "Cancel"}
              </Button>
              <Button
                variant={confirm.kind === "kick" || confirm.kind === "unban" || confirm.kind === "remove" || confirm.kind === "restart" ? "secondary" : "danger"}
                onClick={() => void confirmAction()}
                loading={confirmBusy}
                loadingLabel={confirm.kind === "stop" ? "Stopping…" : confirm.kind === "restart" ? "Restarting…" : confirm.kind === "kick" ? "Kicking…" : confirm.kind === "remove" ? "Removing…" : confirm.kind === "unban" ? "Unbanning…" : "Banning…"}
              >
                {confirm.kind === "stop" ? "Stop realm" : confirm.kind === "restart" ? "Restart realm" : confirm.kind === "kick" ? "Kick" : confirm.kind === "remove" ? "Remove" : confirm.kind === "unban" ? "Unban" : "Ban"}
              </Button>
            </div>
          )}
        >
          {confirm.kind === "stop" && (
            <p>
              Ramsgate, Training and every hunt on this PC close.{" "}
              {players.length > 0
                ? `${plural(players.length, "player")} will be disconnected and the realm goes offline.`
                : "Nobody is playing right now. The realm stays offline until you start it again."}
            </p>
          )}
          {confirm.kind === "restart" && (
            <p>
              Ramsgate, Training and every hunt on this PC close, then the realm starts again with the same settings, usually within a
              minute.{" "}
              {players.length > 0
                ? `${plural(players.length, "player")} will be disconnected; they can join again once it is back.`
                : "Nobody is playing right now."}
            </p>
          )}
          {confirmBusy && realmConfirm && (
            <p className="rh-sub">
              {confirm.kind === "restart"
                ? "You can close this window. The restart carries on, and this page shows when your realm is back."
                : "You can close this window. The stop carries on, and this page shows when your realm is offline."}
            </p>
          )}
          {confirm.kind === "kick" && (
            <>
              <p><strong>{confirmName}</strong> is removed from your realm now. They can join again.</p>
              <p className="rh-sub">{REALM_ONLY_NOTE}</p>
              <TextField
                label="Reason (optional)"
                value={banReason}
                onChange={(event) => setBanReason(event.target.value)}
                maxLength={200}
                hint="Shown to the player."
                disabled={confirmBusy}
                autoComplete="off"
                spellCheck={false}
              />
            </>
          )}
          {confirm.kind === "unban" && (
            <p><strong>{confirmName}</strong> can join your realm again.</p>
          )}
          {confirm.kind === "remove" && (
            <>
              <p>
                <strong>{confirmName}</strong> can no longer join your realm. To let them back in, invite them again.
                {realm?.joinPolicy === "PUBLIC" && " Your realm is Public, so they can still join it again: ban them to keep them out."}
              </p>
              <p className="rh-sub">{REALM_ONLY_NOTE}</p>
            </>
          )}
          {confirm.kind === "ban" && (
            <>
              <p><strong>{confirmName}</strong> is removed now and cannot join your realm until you unban them.</p>
              <p className="rh-sub">{REALM_ONLY_NOTE}</p>
              <TextField
                label="Reason (optional)"
                value={banReason}
                onChange={(event) => setBanReason(event.target.value)}
                maxLength={200}
                hint="Shown to the player and in your ban list."
                disabled={confirmBusy}
                autoComplete="off"
                spellCheck={false}
              />
            </>
          )}
          {confirmError && <p className="feedback bad" role="alert">{confirmError}</p>}
        </Modal>
      )}
    </section>
  );
}

/**
 * The panel shows only for the official server and for Paradox realms, which both use the Mystic Paradox accounts. A
 * local server has its own backend and its own accounts, so nothing is rendered and no status is polled for it.
 */
export default function RealmHostPanel({ style }: { style?: CSSProperties }) {
  const { ready, selected } = useServer();
  const applies = selected?.kind === "official" || selected?.kind === "paradox_realm";
  if (!ready || !applies) return null;
  return <RealmHostCard style={style} />;
}
