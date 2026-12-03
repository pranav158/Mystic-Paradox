import { useCallback, useEffect, useRef, useState, type CSSProperties, type FormEvent } from "react";
import { addServer, type ServerView } from "../api/tauri";
import { Button } from "../components/Button";
import { TextField } from "../components/TextField";
import { useRealmTrust } from "./RealmTrust";
import { useServer } from "./ServerContext";
import { realmLabelForUsername, realmNameForUsername, serverNaming } from "./serverNames";

// [2026-10-13 realms S1] The add form, on the Realms page (the only place a server is added by name since 16 Oct; Discover adds
// through useAddRealm too, 22 Oct).
// [2026-10-14 realms] A realm added here is then asked for its host (the join popup), unless no official sign-in lets the
// directory answer yet; then its host is confirmed at the first Play.
// [2026-10-16] Paradox realms only: local servers are not offered by the official launcher any more (they need a separate
// sign-in on someone else's backend; a self-hosted launcher points at its own backend instead).

// The messages come from the launcher's own validation and are meant to be read as written. They are not run through
// sanitizeError, which would turn a realm name or an address in them into "the update server".
function friendly(err: unknown): string {
  if (typeof err === "string" && err.trim()) return err.trim().slice(0, 400);
  if (err instanceof Error && err.message) return err.message.slice(0, 400);
  return "Something went wrong. Please try again.";
}

export interface AddServerFormProps {
  /** Called as soon as the realm is in the list, with the refreshed list and the server that was added. */
  onAdded?: (list: ServerView[], added: ServerView | undefined) => void;
  style?: CSSProperties;
}

/**
 * [2026-10-22] Adds a Paradox realm to the list by its realm name and confirms its host (the join popup), as the add form and
 * Discover's Join both do. `onAdded` hears of the realm as soon as it is in the list (before the popup), so the join request
 * goes out at once. Resolves with a line to show when the host is confirmed later (the directory could not be asked), else
 * null; rejects with the launcher's readable message when the realm could not be added.
 */
export function useAddRealm() {
  const { sync } = useServer();
  const { ensureHost } = useRealmTrust();
  return useCallback(async (
    realmName: string,
    label: string,
    onAdded?: (list: ServerView[], added: ServerView | undefined) => void,
  ): Promise<string | null> => {
    const next = await addServer({ kind: "paradox_realm", name: label, realmName });
    sync(next);
    // The new server is the one this request named: a realm name is unique in the list.
    const added = next.find((server) => server.kind === "paradox_realm" && server.realmName === realmName);
    if (added) onAdded?.(next, added);
    try {
      // The host is agreed to now (the join popup), or at the first Play when the directory cannot be asked yet. A
      // parent that closed this form has already been told about the server; the popup belongs to the provider.
      if (added) await ensureHost(added);
      return null;
    } catch {
      return `Added ${added ? serverNaming(added).primary : "the realm"}. You will be asked to confirm its host the first time you play.`;
    }
  }, [sync, ensureHost]);
}

// [2026-10-16, owner] A realm is found by its host's username (its realm name is that username in lower case), and is labelled
// "<username>'s Realm". [2026-10-22] The optional name is gone: the label is always the host's.
export function AddServerForm({ onAdded, style }: AddServerFormProps) {
  const addRealm = useAddRealm();
  const [hostName, setHostName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const busyRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const handleAdd = async (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    setError(null);
    setNote(null);
    const realmName = realmNameForUsername(hostName);
    if (!realmName) {
      setError("Enter the host's username: 3 to 24 letters or digits.");
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      const later = await addRealm(realmName, realmLabelForUsername(hostName), (list, added) => {
        if (mountedRef.current) setHostName("");
        onAdded?.(list, added);
      });
      if (later && mountedRef.current) setNote(later);
    } catch (err) {
      if (mountedRef.current) setError(friendly(err));
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  // [2026-10-22] One line beside the page heading: the field (its label read by screen readers) and Join.
  return (
    <form className="join-bar" style={style} onSubmit={(event) => void handleAdd(event)} noValidate aria-label="Join a realm">
      <div className="join-bar-row">
        <TextField
          label="Host's username"
          value={hostName}
          onChange={(event) => setHostName(event.target.value)}
          placeholder="Host's username, for example MysticFox"
          maxLength={24}
          autoComplete="off"
          spellCheck={false}
        />
        <Button type="submit" loading={busy} loadingLabel="Joining…" disabled={busy}>
          Join realm
        </Button>
      </div>
      {error && <p className="feedback bad" role="alert">{error}</p>}
      {note && <p className="feedback" role="status">{note}</p>}
    </form>
  );
}
