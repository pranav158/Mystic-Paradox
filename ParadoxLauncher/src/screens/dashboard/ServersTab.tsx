import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import {
  type ListedRealm,
  listServers,
  realmLookup,
  realmRequestJoin,
  removeServer,
  selectServer,
  type ServerView,
} from "../../api/tauri";
import { ArtBackdrop } from "../../components/ArtBackdrop";
import { RealmTrustNote } from "../../components/RealmTrustNote";
import { useServer } from "../../servers/ServerContext";
import { serverNaming } from "../../servers/serverNames";
import { realmStanding, type RealmStanding } from "../../servers/realmStatus";
import { AddServerForm } from "../../servers/AddServerForm";
import { RealmInvitationsButton } from "../../servers/RealmInvites";
import { RealmDiscover, type DiscoverRealm, type DiscoverState } from "../../servers/RealmDiscover";

// [2026-10-13 realms S1] The launcher's server list: the built-in official server, Paradox realms (our backend, playing
// from the official install unless they have a folder of their own) and local servers (the player's own backend). Every
// command returns the whole refreshed list.

function at(index: number): CSSProperties {
  return { "--i": index } as CSSProperties;
}

// The messages come from the launcher's own validation and are meant to be read as written. They are not run
// through sanitizeError, which would turn the example address in "like https://realm.example.com" into
// "the update server".
function friendly(err: unknown): string {
  if (typeof err === "string" && err.trim()) return err.trim().slice(0, 400);
  if (err instanceof Error && err.message) return err.message.slice(0, 400);
  return "Something went wrong. Please try again.";
}

/**
 * [2026-10-16] Where the player stands with a realm, as the directory answered: allowed in, a join request waiting for the host,
 * an invite waiting for the player, or none of these. Unknown until the realm is looked up (or when it cannot be).
 */
// [2026-10-16] The same standing Home reads (servers/realmStatus.ts), for the signed-in account.
type Standing = RealmStanding;

/** [2026-10-26] Whether a realm in the list can be entered now, from its directory lookup: its host's launcher reports in but the realm is
 * not serving yet = starting. */
type Live = "online" | "starting" | "offline";

export function ServersTab() {
  // [2026-10-13 realms S5] Sign-in, the policy and the status chip follow the selected server, so every change made
  // here is also handed to the shared server state; the red badge of a local server opens its warning popup.
  const { sync } = useServer();
  const [servers, setServers] = useState<ServerView[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ id: string; message: string } | null>(null);
  // [2026-10-16] Each realm's standing (looked up once per realm), and a row's success line (a request sent, an answer).
  const [standing, setStanding] = useState<Record<string, Standing>>({});
  const [live, setLive] = useState<Record<string, Live>>({});
  const [rowNote, setRowNote] = useState<{ id: string; message: string } | null>(null);
  // [2026-10-16] The join request sent right after an add: its answer, under the add form.
  const [addAsk, setAddAsk] = useState<{ tone: "ok" | "bad"; message: string } | null>(null);
  const lookedUpRef = useRef(new Set<string>());
  const mountedRef = useRef(true);
  const busyRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const next = await listServers();
      if (!mountedRef.current) return;
      setServers(next);
      sync(next);
      setLoadError(null);
    } catch (err) {
      if (mountedRef.current) setLoadError(friendly(err));
    }
  }, [sync]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // [2026-10-16] Looks every realm in the list up once (where the player stands); a failed lookup leaves the row without a chip.
  const realmIds = (servers ?? []).filter((server) => server.kind === "paradox_realm").map((server) => server.id).join(",");
  useEffect(() => {
    for (const id of realmIds.split(",").filter(Boolean)) {
      if (lookedUpRef.current.has(id)) continue;
      lookedUpRef.current.add(id);
      realmLookup(id)
        .then((found) => {
          if (!mountedRef.current) return;
          const next: Standing = realmStanding(found, found.own === true);
          setStanding((current) => ({ ...current, [id]: next }));
          setLive((current) => ({ ...current, [id]: found.serving ? "online" : found.online ? "starting" : "offline" }));
        })
        .catch(() => {});
    }
  }, [realmIds]);

  // [2026-10-16] Asks the realm's host to let the player in: sent when a realm is added, and from its row ("Ask to join").
  // After an add the answer is also shown under the add form, where the player is looking: a refusal shown only on the row
  // further down went unnoticed (REALM_NAME_INVALID for a reserved realm name, 16 Oct).
  const askToJoin = useCallback(async (server: ServerView, fromAdd = false): Promise<string | null> => {
    setRowError(null);
    setRowNote(null);
    setAddAsk(null);
    const name = serverNaming(server).primary;
    try {
      const answer = await realmRequestJoin(server.id);
      if (!mountedRef.current) return null;
      setStanding((current) => ({ ...current, [server.id]: answer === "MEMBER" ? "member" : "requested" }));
      const message = answer === "MEMBER"
        ? `You can join ${name}.`
        : `Request sent to the host of ${name}. You can play there once they approve it.`;
      setRowNote({ id: server.id, message });
      if (fromAdd) setAddAsk({ tone: "ok", message });
      return answer;
    } catch (err) {
      if (!mountedRef.current) return null;
      const message = friendly(err);
      setRowError({ id: server.id, message });
      if (fromAdd) setAddAsk({ tone: "bad", message: `The join request to ${name} was not sent: ${message}` });
      return null;
    }
  }, []);

  // One action at a time; each one reports its error on the row it belongs to.
  const act = useCallback(async (key: string, rowId: string, work: () => Promise<ServerView[] | void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(key);
    setRowError(null);
    try {
      const next = await work();
      if (next) sync(next);
      if (mountedRef.current && next) setServers(next);
    } catch (err) {
      if (mountedRef.current) setRowError({ id: rowId, message: friendly(err) });
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  }, [sync]);

  const handleSelect = (server: ServerView) => act(`select:${server.id}`, server.id, () => selectServer(server.id));

  // [2026-11-03] Leave is asked twice in Discover's Your realms filter; this is the second click.
  const handleRemove = (server: ServerView) => void act(`remove:${server.id}`, server.id, () => removeServer(server.id));

  const working = busy != null;
  // [2026-10-26] Realms only: the built-in official entry is never listed (its
  // install is the game folder realms play from; Library chooses it). Its selection moves to the player's realm (lib/ownRealmSelection).
  // [2026-10-26] Local servers neither.
  const shown = servers?.filter((server) => server.kind === "paradox_realm") ?? null;
  // The player's own realm first, then the one in use, then the list's order.
  const ownFirst = (a: ServerView, b: ServerView) =>
    Number(standing[b.id] === "own") - Number(standing[a.id] === "own") || Number(b.selected) - Number(a.selected);

  // [2026-11-03] A realm joined by username or from Discover is also the realm Play uses
  // once the host lets the player in (the join request's answer MEMBER): one click, not Join then Use this realm.
  const realmAdded = (list: ServerView[], added: ServerView | undefined, fromForm = true) => {
    if (!mountedRef.current) return;
    setServers(list);
    if (added?.kind === "paradox_realm") {
      lookedUpRef.current.add(added.id);
      void askToJoin(added, fromForm).then((answer) => {
        if (answer === "MEMBER" && mountedRef.current && !added.selected) void handleSelect(added);
      });
    }
  };

  // [2026-10-22] Where the page stands with a realm shown in Discover: the server it is in the list as, and that row's answer.
  const discoverState = (realm: ListedRealm): DiscoverState => {
    const server = servers?.find((candidate) => candidate.kind === "paradox_realm" && candidate.realmName === realm.name);
    if (!server) return {};
    return {
      server,
      standing: standing[server.id],
      note: rowNote?.id === server.id ? rowNote.message : null,
      error: rowError?.id === server.id ? rowError.message : null,
    };
  };

  // [2026-11-03] The player's realms as Discover
  // rows: an unlisted row named by the list's label with its state from the lookup, which Discover replaces by its own row for a
  // realm it lists.
  const mine: DiscoverRealm[] | undefined = shown?.slice().sort(ownFirst).map((server) => {
    const name = server.realmName ?? server.id;
    const own = standing[server.id] === "own";
    return {
      name, hostName: null, label: serverNaming(server).primary, unlisted: true, live: live[server.id],
      online: live[server.id] !== "offline", serving: live[server.id] === "online", playerCount: 0, memberCount: 0,
      joinPolicy: "", member: standing[server.id] === "member" || own, own, requested: standing[server.id] === "requested", invited: false,
    };
  });


  return (
    <div className="subpage">
      <ArtBackdrop motes={false} depth={6} />
      <div className="subpage-inner realms-page">
        {/* [2026-10-22] The page heading with the join field beside it. */}
        <div className="realms-head-row">
          <header className="page-head reveal" style={at(0)}>
            <p className="eyebrow">Where you play</p>
            <h1 className="page-title">Realms</h1>
            <p className="page-desc">
              A Paradox realm is a player&apos;s game hosted on their own PC. Join one by its host&apos;s username or pick one in
              Discover; you play with your Mystic Paradox account, from your game folder.
            </p>
          </header>
          <section className="glass card reveal realms-head-join" style={at(1)} aria-label="Join a realm">
            <div className="section">
              <p className="eyebrow">Join by username</p>
              <AddServerForm onAdded={realmAdded} />
              {addAsk && (
                <p className={`feedback add-ask ${addAsk.tone}`} role={addAsk.tone === "bad" ? "alert" : "status"}>{addAsk.message}</p>
              )}
            </div>
          </section>
        </div>

        {/* [2026-11-03] Discover is the page's
            list; its Your realms filter shows the player's realms (their own first) with Leave; the invitations sit by its heading. */}
        <div className="glass card reveal discover-card-shell" style={at(2)}>
          <RealmDiscover
            stateFor={discoverState}
            onAdded={(list, added) => realmAdded(list, added, false)}
            onUse={(server) => void handleSelect(server)}
            onAsk={(server) => void askToJoin(server).then((answer) => {
              // Accept (an invite) or a request the realm lets in at once: also the realm Play uses, in the same click.
              if (answer === "MEMBER" && mountedRef.current) void handleSelect(server);
            })}
            mine={mine}
            mineError={loadError}
            onRefresh={() => void refresh()}
            onLeave={handleRemove}
            headExtra={<RealmInvitationsButton onChanged={(list) => { if (mountedRef.current) setServers(list); }} />}
            working={working}
          />
          <RealmTrustNote />
        </div>
      </div>
    </div>
  );
}
