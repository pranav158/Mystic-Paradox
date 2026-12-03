// [2026-10-15] The official server's play switch (`officialPlay` of its status). Pure, so the workflow tests load it as it is.
import type { OfficialPlay } from "../api/types";
import type { RealmStatus } from "./realmStatus";

/** The note when the official server is switched off and the backend sent no message of its own. */
export const OFFICIAL_UNAVAILABLE_NOTE = "The official server is currently unavailable. Join or host a realm.";

/** True only when the official server answered that it is off. A missing answer, or an older backend, means available. */
export function officialUnavailable(play: OfficialPlay | null | undefined): boolean {
  return play?.available === false;
}

/** The note for an unavailable official server: the backend's own message (kept short), or the launcher's sentence. */
export function officialUnavailableNote(play: OfficialPlay | null | undefined): string {
  const message = play?.message?.trim().slice(0, 300);
  return message ? message : OFFICIAL_UNAVAILABLE_NOTE;
}

/**
 * [2026-10-19] Home's step while the official server's play switch is off: everyone plays on realms, so Play becomes the
 * way there. With the account's own realm in this PC's list: switch to it. Otherwise: create one (the Host realm page), or, in
 * a build without hosting, add a friend's (the Realms page). A message of the server's own (not the default note) follows.
 */
export interface OfficialPlayStep {
  title: string;
  line: string;
  button: string;
  action: "use-realm" | "create-realm" | "open-realms";
}

export function officialPlayStep(
  play: OfficialPlay | null | undefined,
  options: { ownRealm: boolean; hostAvailable: boolean },
): OfficialPlayStep | null {
  if (!officialUnavailable(play)) return null;
  const note = officialUnavailableNote(play);
  const extra = note === OFFICIAL_UNAVAILABLE_NOTE ? "" : ` ${note}`;
  if (options.ownRealm) {
    return {
      title: "Play on your realm",
      line: `Everyone plays on realms right now. Switch to your realm, and start it on the Host realm page if it isn't running.${extra}`,
      button: "Use my realm",
      action: "use-realm",
    };
  }
  if (options.hostAvailable) {
    return {
      title: "Create your realm to start playing",
      line: `Everyone plays on realms right now. Create your own realm (it runs on this PC), or add a friend's on the Realms page.${extra}`,
      button: "Create your realm",
      action: "create-realm",
    };
  }
  return {
    title: "Join a realm to start playing",
    line: `Everyone plays on realms right now. Add a friend's realm on the Realms page.${extra}`,
    button: "Open Realms",
    action: "open-realms",
  };
}

/** True when a server cannot be played right now: the official server while its play switch is off. */
export function serverUnavailable(server: { kind: string }, play: OfficialPlay | null | undefined): boolean {
  return server.kind === "official" && officialUnavailable(play);
}

/** The Home badge beside the selected server: the realm panel's chip tones (`chip good|warn|bad`; "neutral" is a plain chip). */
export interface ServerStatusBadge {
  text: string;
  tone: "good" | "warn" | "bad" | "neutral";
}

/**
 * [2026-10-16] For a realm in solo mode, "Solo mode" (amber) for everyone but its host.
 * [2026-10-15] The badge for the selected server on Home: "Online" when its backend is healthy, "Degraded" when it answers
 * but is not healthy, and a red "Unavailable" when the server cannot be reached. No badge while the first check is still
 * running. [2026-10-19] The official play switch off reads "Realms only" (plain), beside Home's step to a realm.
 * [2026-10-16] A Paradox realm follows the realm itself (`realm`, from realmStatus.ts): "Online" only while it can be
 * entered, "Starting" while this PC starts the player's own realm, a plain "Offline" while its host has not started it, and
 * no badge while that is not known. Our backend's Unavailable and Degraded still come first: a realm needs it too.
 */
export function serverStatusBadge(input: {
  kind: string;
  health: "checking" | "online" | "degraded" | "unreachable";
  officialPlay: OfficialPlay | null | undefined;
  realm?: RealmStatus | null;
}): ServerStatusBadge | null {
  if (input.health === "unreachable") return { text: "Unavailable", tone: "bad" };
  if (serverUnavailable(input, input.officialPlay)) return { text: "Realms only", tone: "neutral" };
  if (input.health === "degraded") return { text: "Degraded", tone: "warn" };
  if (input.kind === "paradox_realm") {
    if (input.health !== "online" || !input.realm) return null;
    // [2026-10-16] A realm in solo mode is closed to everyone but its host (the directory says not serving for them).
    if (input.realm.standing === "solo") return { text: "Solo mode", tone: "warn" };
    if (input.realm.state === "serving") return { text: "Online", tone: "good" };
    if (input.realm.state === "starting") return { text: "Starting", tone: "warn" };
    return { text: "Offline", tone: "neutral" };
  }
  if (input.health === "online") return { text: "Online", tone: "good" };
  return null;
}
