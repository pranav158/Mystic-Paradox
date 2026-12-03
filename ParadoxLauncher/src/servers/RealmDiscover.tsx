import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { realmListed, type ListedRealm, type ServerView } from "../api/tauri";
import { Button } from "../components/Button";
import {
  CheckIcon, ChevronLeftIcon, ChevronRightIcon, ClockIcon, GlobeIcon, HostRealmIcon, LockIcon, LogoutIcon, PlayIcon, PlayersIcon,
  RefreshIcon, SearchIcon, SparkIcon, UserPlusIcon,
} from "../components/icons";
import { useAddRealm } from "./AddServerForm";
import { realmLabelForUsername } from "./serverNames";
import type { RealmStanding } from "./realmStatus";
import { RealmPing } from "./RealmPing";

// [2026-10-22] Discover: the realms their hosts chose to show (GET /launcher/v1/realms/listed, online first), with the
// realm, its host, whether it can be entered, how many play there and who may join. Join adds the realm to the player's list
// through the add form's own path (useAddRealm: the host popup, then the join request the Realms page sends).

// The directory answers at most 50 a request; Discover reads every listed realm (up to MAX_LISTED) and pages them itself, so
// "Page 1 of N" and the search cover them all.
const PAGE = 50;
const MAX_LISTED = 200;

function friendly(err: unknown): string {
  if (typeof err === "string" && err.trim()) return err.trim().slice(0, 400);
  if (err instanceof Error && err.message) return err.message.slice(0, 400);
  return "Something went wrong. Please try again.";
}

/** Every listed realm (pages of 50 until a short one, at most MAX_LISTED); `refresh` reads them again. */
export function useListedRealms() {
  const [realms, setRealms] = useState<ListedRealm[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const mountedRef = useRef(true);
  const readRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const load = useCallback(async () => {
    const read = ++readRef.current;
    setLoading(true);
    try {
      const all: ListedRealm[] = [];
      for (let offset = 0; offset < MAX_LISTED; offset += PAGE) {
        const page = await realmListed(offset, PAGE);
        if (!mountedRef.current || read !== readRef.current) return;
        // A realm that moved between pages while they were read is shown once.
        all.push(...page.filter((realm) => !all.some((seen) => seen.name === realm.name)));
        if (page.length < PAGE) break;
      }
      setRealms(all);
      setError(null);
    } catch (err) {
      if (mountedRef.current && read === readRef.current) setError(friendly(err));
    } finally {
      if (mountedRef.current && read === readRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  return { realms, error, loading, refresh: () => void load() };
}

/** What the Realms page knows of a listed realm: the server it is in the list as, its standing there, and a row's answer. */
export interface DiscoverState {
  server?: ServerView;
  standing?: RealmStanding;
  note?: string | null;
  error?: string | null;
}

/**
 * [2026-11-03] A row of Discover. A realm in the player's list that its host does not show in Discover is still a row of the
 * "Your realms" filter: `unlisted`, named by the list's label, its state from the directory lookup (`live`, unknown until read).
 */
export interface DiscoverRealm extends ListedRealm {
  unlisted?: boolean;
  label?: string;
  live?: "online" | "starting" | "offline";
}

type Filter = "all" | "mine" | "online" | "public" | "hosted";

// [2026-10-26] Most hosted: every realm, the longest
// hosted (with someone playing) first. [2026-11-03] Your realms: the player's list (their own realm first), with Leave.
const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "mine", label: "Your realms" },
  { id: "online", label: "Online" },
  { id: "public", label: "Public" },
  { id: "hosted", label: "Most hosted" },
];

/** [2026-10-26] "Hosted: 60 hrs": the time the realm served with someone playing in it; nothing before its first minute. */
export function hostedLabel(minutes: number | undefined): string | null {
  if (!minutes || minutes < 1) return null;
  if (minutes < 60) return `Hosted: ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `Hosted: ${hours} ${hours === 1 ? "hr" : "hrs"}`;
}

/** "LyraSpark's Realm", or the realm name when the host's name is not known. */
export function listedLabel(realm: DiscoverRealm): string {
  if (realm.label) return realm.label;
  return realm.hostName ? realmLabelForUsername(realm.hostName) : realm.name;
}

function liveState(realm: DiscoverRealm, state: DiscoverState): { tone: string; label: string } {
  // [2026-10-16] A solo realm lets in its host only: it says so in place of its state.
  if (state.standing === "solo") return { tone: "warn", label: "Solo mode" };
  if (realm.unlisted) {
    if (realm.live === "online") return { tone: "good", label: "Online" };
    if (realm.live === "starting") return { tone: "warn", label: "Starting" };
    return { tone: "", label: realm.live ? "Offline" : "…" };
  }
  if (realm.serving) return { tone: "good", label: "Online" };
  if (realm.online) return { tone: "warn", label: "Not started" };
  return { tone: "", label: "Offline" };
}

/** [2026-11-03] How the button looks. */
type ActionStyle = "join" | "play" | "request";

type Action =
  | { kind: "join" | "ask" | "use"; label: string; style: ActionStyle }
  | { kind: "wait"; label: string; icon: "clock" | "lock" }
  | { kind: "none"; chip: string; tone: string };

/**
 * The row's action, named for what the click does. In the list already: In use, Requested, Request (All) or Not allowed (Your
 * realms) when the host does not let the player in, Solo, or Play here (the realm Play uses; one click). Not in the list: the
 * player's own realm, Requested, Accept (an invite), Join (allowed, or a public realm: added and used at once) or Request (an
 * allowlisted realm).
 */
export function discoverAction(realm: DiscoverRealm, state: DiscoverState, mine = false): Action {
  const standing = state.standing;
  if (state.server) {
    if (state.server.selected) return { kind: "none", chip: "In use", tone: "good" };
    if (standing === "requested" || (!standing && realm.requested)) return { kind: "wait", label: "Requested", icon: "clock" };
    // [2026-11-03] Your realms are realms already joined: one the host no longer
    // lets the player into (removed, request turned down) says so there, with Leave; asking again is All's (Discover's) business.
    if (standing === "none") return mine ? { kind: "wait", label: "Not allowed", icon: "lock" } : { kind: "ask", label: "Request", style: "request" };
    // [2026-11-03] Invites are answered from Invitations; here an invited realm is simply joined
    // (the join uses the invite).
    if (standing === "invited") return { kind: "ask", label: "Join", style: "join" };
    if (standing === "solo") return { kind: "wait", label: "Solo", icon: "lock" };
    // [2026-11-03] One click: this becomes the realm Play uses.
    return { kind: "use", label: "Play here", style: "play" };
  }
  if (realm.own) return { kind: "none", chip: "Your realm", tone: "good" };
  if (realm.requested) return { kind: "wait", label: "Requested", icon: "clock" };
  if (realm.member || realm.invited || realm.joinPolicy === "PUBLIC") return { kind: "join", label: "Join", style: "join" };
  return { kind: "ask", label: "Request", style: "request" };
}

const ACTION_ICON: Record<ActionStyle, () => ReactNode> = {
  join: () => <PlayIcon />,
  play: () => <PlayIcon />,
  request: () => <UserPlusIcon />,
};

// [2026-10-28] Who can join: a badge of one width with its icon, so the column lines up from row to row.
function accessChip(realm: DiscoverRealm) {
  if (realm.unlisted) return null;
  return realm.joinPolicy === "PUBLIC"
    ? <span className="realm-access tone-live"><GlobeIcon />Public</span>
    : <span className="realm-access"><LockIcon />Allowlisted</span>;
}

// [2026-10-28] The small tags after a realm's name (Featured, Invited, In your list...): one quiet style, coloured by meaning.
function standingChip(realm: DiscoverRealm, state: DiscoverState) {
  // The action already says "Your realm" for an own realm that is not in the list.
  if (realm.own || state.standing === "own") return state.server ? <span className="realm-tag tone-good">Your realm</span> : null;
  if (realm.unlisted) return null;
  if (realm.invited && !state.server) return <span className="realm-tag tone-live">Invited</span>;
  if (state.server) return <span className="realm-tag">In your list</span>;
  if (realm.member) return <span className="realm-tag tone-good">Allowed</span>;
  return null;
}

// A steady colour per realm for its initial, so a realm is recognised at a glance.
function hueOf(name: string): number {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) % 360;
  return hash;
}

/** [2026-10-22] A realm's initial on its own colour (keyed by the realm name), the same in Discover and in Your realms. */
export function RealmInitial({ realmName, label }: { realmName: string; label: string }) {
  const letter = label.trim().charAt(0).toUpperCase() || "?";
  return <span className="discover-avatar" style={{ "--hue": hueOf(realmName) } as CSSProperties} aria-hidden="true">{letter}</span>;
}

function Avatar({ realm }: { realm: DiscoverRealm }) {
  return <RealmInitial realmName={realm.name} label={realm.hostName ?? realm.label ?? realm.name} />;
}

interface ItemProps {
  realm: DiscoverRealm;
  state: DiscoverState;
  busy: boolean;
  disabled: boolean;
  error: string | null;
  onAct: (realm: DiscoverRealm, action: Action) => void;
  /** [2026-11-03] The Your realms filter: Leave takes the realm off the list (asked twice; never the player's own realm). */
  leave?: { confirming: boolean; onLeave: () => void; onKeep: () => void };
  /** The row is in the Your realms filter. */
  mine?: boolean;
}

// [2026-10-28] Every action is a button of one size with its icon; In use / Your realm take the same place as a filled pill.
function ActionButton({ realm, state, busy, disabled, onAct, mine }: Omit<ItemProps, "error" | "leave">) {
  const action = discoverAction(realm, state, mine);
  if (action.kind === "none") {
    return <span className={`realm-pill tone-${action.tone}`}>{action.chip === "In use" ? <CheckIcon /> : <HostRealmIcon />}{action.chip}</span>;
  }
  if (action.kind === "wait") {
    return <Button variant="secondary" size="sm" disabled>{action.icon === "lock" ? <LockIcon /> : <ClockIcon />}{action.label}</Button>;
  }
  return (
    <Button
      variant={action.style === "join" || action.style === "play" ? "primary" : "secondary"}
      size="sm"
      className={`realm-btn-${action.style}`}
      loading={busy}
      loadingLabel={action.style === "request" ? "Sending…" : "Joining…"}
      disabled={disabled}
      aria-label={`${action.label}: ${listedLabel(realm)}`}
      onClick={() => onAct(realm, action)}
    >
      {ACTION_ICON[action.style]()}{action.label}
    </Button>
  );
}

function Feedback({ state, error }: { state: DiscoverState; error: string | null }) {
  const bad = error ?? state.error ?? null;
  if (bad) return <p className="feedback bad" role="alert">{bad}</p>;
  if (state.note) return <p className="feedback ok" role="status">{state.note}</p>;
  return null;
}

function Status({ realm, state }: { realm: DiscoverRealm; state: DiscoverState }) {
  const live = liveState(realm, state);
  return (
    <span className={`discover-status${live.tone ? ` tone-${live.tone}` : ""}`}>
      <span className="dot" aria-hidden="true" />{live.label}
    </span>
  );
}

function Players({ realm }: { realm: DiscoverRealm }) {
  if (realm.unlisted) return null;
  return (
    <span className="discover-players" title={`${realm.memberCount} allowed ${realm.memberCount === 1 ? "player" : "players"}`}>
      <PlayersIcon />
      {realm.serving ? `${realm.playerCount} playing` : `${realm.memberCount} ${realm.memberCount === 1 ? "member" : "members"}`}
    </span>
  );
}

function Hosted({ realm }: { realm: ListedRealm }) {
  const label = hostedLabel(realm.hostedMinutes);
  return label ? <span className="discover-hosted" title="Time this realm was online with someone playing in it">{label}</span> : null;
}

function Row(props: ItemProps) {
  const { realm, state, error, leave } = props;
  return (
    <div className="discover-row" data-live={realm.serving} data-selected={state.server?.selected ?? false}>
      <div className="discover-row-main">
        <Avatar realm={realm} />
        <div className="min-w-0 discover-row-name">
          <h3 className="discover-name discover-name-line">
            <span className="truncate" title={listedLabel(realm)}>{listedLabel(realm)}</span>
            {/* [2026-10-26] Featured by Mystic Paradox (the manager's Discover page): first in the list, with this tag. */}
            {realm.featured && <span className="realm-tag tone-gold"><SparkIcon />Featured</span>}
            {standingChip(realm, state)}
          </h3>
          <p className="discover-sub truncate">{realm.name}</p>
        </div>
        <div className="discover-row-meta">
          <Status realm={realm} state={state} />
          {/* [2026-11-02] A realm in the player's list that they played: its last measured ping. */}
          <RealmPing ping={state.server?.lastPing} />
          <Players realm={realm} />
          <Hosted realm={realm} />
        </div>
        <div className="discover-chips">{accessChip(realm)}</div>
        <div className={`discover-row-action realm-action${leave?.confirming ? " is-confirming" : ""}`}>
          {leave?.confirming ? (
            <>
              <Button variant="danger" size="sm" disabled={props.disabled} onClick={leave.onLeave}>Click again to leave</Button>
              <Button variant="ghost" size="sm" onClick={leave.onKeep}>Keep</Button>
            </>
          ) : (
            <>
              <ActionButton {...props} />
              {leave && (
                <Button variant="ghost" size="sm" className="realm-leave" disabled={props.disabled} aria-label={`Leave ${listedLabel(realm)}`} onClick={leave.onLeave}>
                  <LogoutIcon />Leave
                </Button>
              )}
            </>
          )}
        </div>
      </div>
      <Feedback state={state} error={error} />
    </div>
  );
}

export interface RealmDiscoverProps {
  /** Where the Realms page stands with a listed realm (in the list, its standing, a row's answer). */
  stateFor: (realm: ListedRealm) => DiscoverState;
  /** The realm is in the list now: the Realms page refreshes and sends the join request. */
  onAdded: (list: ServerView[], added: ServerView | undefined) => void;
  /** Use this realm / Ask to join for a realm already in the list. */
  onUse: (server: ServerView) => void;
  onAsk: (server: ServerView) => void;
  /** [2026-11-03] The player's realms (the Your realms filter), in their order, each as Discover lists it or as an unlisted row. */
  mine?: DiscoverRealm[];
  /** Takes a realm off the player's list (the second click of Leave). */
  onLeave?: (server: ServerView) => void;
  /** Beside the heading (the invitations button). */
  headExtra?: ReactNode;
  /** The player's list could not be read. */
  mineError?: string | null;
  /** [2026-11-05] Refresh also re-reads the player's list (its pings). */
  onRefresh?: () => void;
  /** Another action of the page runs. */
  working: boolean;
  /** Realms per page ("Page 1 of N"). */
  pageSize?: number;
}

// [2026-10-22] One row per realm, a page at a time ("Page 1 of N"), searched and filtered over every listed realm.
export function RealmDiscover({
  stateFor, onAdded, onUse, onAsk, mine, onLeave, headExtra, mineError, onRefresh, working, pageSize = 8,
}: RealmDiscoverProps) {
  const listed = useListedRealms();
  const addRealm = useAddRealm();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [joining, setJoining] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [page, setPage] = useState(0);
  const [confirmLeave, setConfirmLeave] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const join = async (realm: ListedRealm) => {
    if (joining) return;
    setJoining(realm.name);
    setErrors((current) => { const next = { ...current }; delete next[realm.name]; return next; });
    try {
      const later = await addRealm(realm.name, listedLabel(realm), onAdded);
      if (later && mountedRef.current) setNotes((current) => ({ ...current, [realm.name]: later }));
    } catch (err) {
      if (mountedRef.current) setErrors((current) => ({ ...current, [realm.name]: friendly(err) }));
    } finally {
      if (mountedRef.current) setJoining(null);
    }
  };

  const act = (realm: DiscoverRealm, action: Action) => {
    setConfirmLeave(null);
    const server = stateFor(realm).server;
    if (server && action.kind === "use") return onUse(server);
    if (server && action.kind === "ask") return onAsk(server);
    void join(realm);
  };

  const all = listed.realms ?? [];
  const needle = query.trim().toLowerCase();
  const shown = useMemo(() => {
    // Your realms keeps the page's order; a realm Discover lists shows its listed row (players, who can join, hosted time).
    const source: DiscoverRealm[] = filter === "mine"
      ? (mine ?? []).map((realm) => listed.realms?.find((item) => item.name === realm.name) ?? realm)
      : listed.realms ?? [];
    const found = source.filter((realm) => {
      if (filter === "online" && !realm.serving) return false;
      if (filter === "public" && realm.joinPolicy !== "PUBLIC") return false;
      if (!needle) return true;
      return realm.name.includes(needle) || (realm.hostName ?? realm.label ?? "").toLowerCase().includes(needle);
    });
    // Array.prototype.sort is stable: realms with the same time keep the directory's order.
    return filter === "hosted" ? found.slice().sort((a, b) => (b.hostedMinutes ?? 0) - (a.hostedMinutes ?? 0)) : found;
  }, [listed.realms, mine, filter, needle]);
  const onlineCount = all.filter((realm) => realm.serving).length;
  // A new search or filter starts at the first page; a page past the end (the list got shorter) shows the last one.
  useEffect(() => { setPage(0); setConfirmLeave(null); }, [filter, needle]);
  const pages = Math.max(1, Math.ceil(shown.length / pageSize));
  const current = Math.min(page, pages - 1);

  const items: ItemProps[] = shown.slice(current * pageSize, (current + 1) * pageSize).map((realm) => {
    const state = stateFor(realm);
    const server = state.server;
    const leavable = filter === "mine" && onLeave && server?.removable && state.standing !== "own" && !realm.own;
    return {
      realm,
      state: { ...state, note: state.note ?? notes[realm.name] ?? null },
      busy: joining === realm.name,
      disabled: working || joining != null,
      error: errors[realm.name] ?? null,
      onAct: act,
      mine: filter === "mine",
      leave: leavable && server ? {
        confirming: confirmLeave === realm.name,
        onLeave: () => {
          if (confirmLeave !== realm.name) return setConfirmLeave(realm.name);
          setConfirmLeave(null);
          onLeave(server);
        },
        onKeep: () => setConfirmLeave(null),
      } : undefined,
    };
  });

  const mineList = filter === "mine";
  return (
    <section className="discover" aria-label="Discover realms">
      <div className="discover-head">
        <div className="discover-head-line">
          <h2 className="section-title">Discover</h2>
          {headExtra}
        </div>
        <p className="section-desc">
          {listed.realms == null
            ? "Realms their hosts show to everyone."
            : `${all.length} ${all.length === 1 ? "realm" : "realms"}, ${onlineCount} online now. Hosts choose to show their realm here.`}
        </p>
      </div>
      <div className="discover-toolbar">
        <label className="discover-search">
          <SearchIcon />
          <span className="sr-only">Search realms</span>
          <input
            className="input"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search by realm or host"
            maxLength={24}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <div className="segmented discover-filter" style={{ "--count": FILTERS.length, "--index": FILTERS.findIndex((item) => item.id === filter) } as CSSProperties} role="group" aria-label="Show">
          <span className="segmented-thumb" aria-hidden="true" />
          {FILTERS.map((item) => (
            <button key={item.id} type="button" aria-pressed={filter === item.id} onClick={() => setFilter(item.id)}>{item.label}</button>
          ))}
        </div>
        <button type="button" className={`icon-button${listed.loading ? " spinning" : ""}`} onClick={() => { listed.refresh(); onRefresh?.(); }} aria-label="Refresh the list" title="Refresh">
          <RefreshIcon />
        </button>
      </div>

      {mineList ? (
        <>
          {mine == null && !mineError && <div className="loader-bar discover-loader" />}
          {mineError && <p className="discover-empty feedback bad" role="alert">{mineError}</p>}
          {mine != null && mine.length === 0 && (
            <p className="discover-empty muted">No realms yet. Your own realm shows here once it is created; join others from All or by their host&apos;s username.</p>
          )}
          {mine != null && mine.length > 0 && shown.length === 0 && (
            <p className="discover-empty muted">No realm matches{needle ? ` "${query.trim()}"` : ""}.</p>
          )}
        </>
      ) : (
        <>
          {listed.realms == null && !listed.error && <div className="loader-bar discover-loader" />}
          {listed.error && (
            <div className="discover-empty">
              <p className="feedback bad" role="alert">{listed.error}</p>
              <Button variant="secondary" size="sm" onClick={listed.refresh}>Try again</Button>
            </div>
          )}
          {listed.realms != null && all.length === 0 && (
            <p className="discover-empty muted">No realm is shown in Discover yet. A host shows theirs from the Host realm page.</p>
          )}
          {listed.realms != null && all.length > 0 && shown.length === 0 && (
            <p className="discover-empty muted">No realm matches{needle ? ` "${query.trim()}"` : ""}.</p>
          )}
        </>
      )}

      {items.length > 0 && (
        <div className={`discover-list${mineList ? " is-mine" : ""}`}>{items.map((item) => <Row key={item.realm.name} {...item} />)}</div>
      )}

      {pages > 1 && (
        <nav className="discover-pager" aria-label="Discover pages">
          <button type="button" className="icon-button" disabled={current === 0} onClick={() => setPage(current - 1)} aria-label="Previous page">
            <ChevronLeftIcon />
          </button>
          <span aria-live="polite">Page {current + 1} of {pages}</span>
          <button type="button" className="icon-button" disabled={current >= pages - 1} onClick={() => setPage(current + 1)} aria-label="Next page">
            <ChevronRightIcon />
          </button>
        </nav>
      )}
    </section>
  );
}
