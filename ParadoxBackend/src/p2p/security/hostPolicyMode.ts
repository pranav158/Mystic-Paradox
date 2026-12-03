import { logger } from "../../logger";
import { RecordHostPolicyEvent } from "../observability/hostPolicyEvents";

// [2026-10-16] The POLICY rules for a player host's writes (a realm hub or a hosted hunt):
//   - the item classes a host may not grant (hostGrantPolicy.ts: PREMIUM_CURRENCY = Platinum, HUNT_PASS, COSMETIC, ENTITLEMENT) and the
//     no-reward session of a hosted Training hunt (NO_REWARD_SESSION);
//   - the daily premium draft token's balance cap (hostDraftPremium.ts);
//   - the write kinds a hub or a hunt may not write (hubAuthorization.ts WRITE_KIND_NOT_ALLOWED_IN_HUB, hostWrites.ts
//     WRITE_KIND_NOT_ALLOWED);
//   - [2026-10-17] the host XP ceilings and a full player level track (controllers/progression.ts HostLimitOnlyLogs).
// Every refusal of these kinds was the game's own normal flow (the Training tutorial, the daily draft token, town Hunt Pass XP, a
// max-level player's XP), and a refused write during a player's inventory load sends that player back to the menu.
// [2026-10-17] One rule set: there is no enforce mode any more (it was MYSTICPARADOX_HOST_POLICY=enforce). These
// rules are monitored, never refused: each one is logged as [HostPolicyObserve] would refuse ... and the write goes through as a
// dedicated server's would; every host write is tagged (p2pHostWrites, the ledger). The variable is no longer read; a startup warning
// names it while it is still set.
// Always enforced: who may write (PLAYER_HOST_AUTH_REQUIRED, HUNT_NOT_FOUND, HUNT_NOT_RUNNING, NOT_A_MEMBER, MEMBER_NOT_ADMITTED,
// MEMBER_NOT_PRESENT, the emergency stop, P2P_HOST_WRITES=off), the reforge and rank-confirm rules, the wallet's own balance and
// prestige gates, and the ledger.

/** The retired variable, read only for the startup warning. */
export const HOST_POLICY_ENV = "MYSTICPARADOX_HOST_POLICY";

/** Logs one policy rule a host write broke and went through. `what` names the rule (grant class, draft premium, write kind); `detail` the tags. */
export function NoteHostPolicyWouldRefuse(what: string, detail: string, sink: { warn(message: string): void } = logger): void {
    sink.warn(`[HostPolicyObserve] would refuse ${what} ${detail}`);
    // [2026-10-17] Also kept for the per-host report (observability/hostPolicyEvents.ts; a no-op until the module turns it on).
    RecordHostPolicyEvent(what, detail);
}

/** One startup line: the host policy is monitor-only (plus a warning while the retired variable is still set). */
export function LogHostPolicyMode(environment: NodeJS.ProcessEnv = process.env,
    sink: { info(message: string): void; warn(message: string): void } = logger): void {
    const Raw = (environment[HOST_POLICY_ENV] ?? "").trim();
    if (Raw !== "") {
        sink.warn(`[Startup] WARNING: ${HOST_POLICY_ENV}=${JSON.stringify(Raw)} is no longer read (one rule set since 17 Oct 2026); ` +
            "remove it from the environment");
    }
    sink.info("[Startup] host policy: monitor only - host grant classes, the no-reward session, the draft token cap, write kinds and " +
        "the host XP limits refuse nothing; each would-be refusal is logged as [HostPolicyObserve]");
}
