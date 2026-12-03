/*
 * Original work Copyright (C) 2026 gwog :3 (SyST3MDeV/Undaunted)
 * Modified work Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 *
 * Licensed under the GNU Affero General Public License v3.0.
 * You may obtain a copy of the License at the root of this repository.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { Router } from "express";
import { logger } from "../logger";
import { HasParadoxBackendAuth } from "../middleware/HasParadoxBackendAuth";
import { loadGameData } from "../gameData/loader";
import { GauntletConfigPayload, GauntletGuildRewardsPayload, GauntletLeaderboardPayload, GauntletProgressionPayload,
    GauntletSeasonConfigPayload } from "../gauntletPayloads";
import { ClaimGauntletGuildRewards, GauntletGuildRewardLevel, GauntletLeaderboard, GauntletLevelAccess, GauntletRecordNow, GauntletSeasonNow,
    GuildLevelNow, ProcessGauntletRunReport, SettleGauntletWallet } from "../controllers/gauntlet";
import { GauntletProgressionAnswer } from "../gauntlet/gauntletProgress";
import { ProcessTrialsRunReport, TrialsAllAnswer, TrialsGroupBoardAnswer, TrialsGroupEntryAnswer, TrialsSoloBoardAnswer,
    TrialsSoloEntryAnswer } from "../controllers/trials";
import { GauntletModeOf } from "../matchmakingHuntPolicy";
const progressionconfig = loadGameData<any>("progression_config.json");
import { GetEscalationProgress, SaveEscalationProgress } from "../controllers/escalationProgress";
import { GetEntitlementsForUser } from "../controllers/entitlements";
import { GetHuntPassRewardRestore, GetServerEntitlementGrants, HuntPassRewardPathFromGameData, JudgeServerEntitlementGrant, LogServerEntitlementGrant,
	RewardEntitlementRulesFromGameData } from "../controllers/serverEntitlementGrants";
import { IsValidEntitlementName } from "../persistence/contracts/EntitlementRepository";
import { ACTIVE_HUNTPASS_PROGRESSION_ID, IsHostRuntimeAuth, RefuseUnauthorizedHostWrite, TagHostWrite } from "../controllers/progression";
import { MonitorBountyDeleteRaw, MonitorBountyLoad, MonitorBountySave, MonitorCooldownLoad, MonitorCooldownSave, MonitorSourceOf } from "../diagnostics/economyMonitor";
import { CooldownSaveValidationError, IsAuthorizedCooldownReader, IsAuthorizedCooldownWriter, IsHostCooldownWriter } from "../cooldownState";
import { GetCooldownState, SaveCooldowns, StartCooldownHandlers } from "../controllers/cooldowns";
import { BountyDeleteIds, BountyGroupCounts, BountySaveValidationError, BountyStatePayload, HostBountyDeleteSummary, HostBountyWriteSummary, IsAuthorizedBountyReader, IsAuthorizedBountyWriter, IsHostBountyWriter, MergeHostBountyState, NewlyClaimedBountyIds } from "../bountyState";
import { RecordChallengeClaimsActivity } from "../activity/activityMonitor";
import { DeleteBountyInstances, GetBountyState, SaveBountyState } from "../controllers/bounty";
import { EscalationSeasonProgressUpdate, EscalationTuning, GetEscalationTuning, IsAuthorizedEscalationReader, IsAuthorizedEscalationWriter, IsHostEscalationSeasonAllowed, IsHostEscalationWriter, MergeHostEscalationProgress, RecordToEscalationPayload } from "../escalationProgress";
import { GetRepositories } from "../persistence";
import { GetP2PExtension } from "../extensions/p2p";
import { ActiveSeasonWindow } from "../seasonWindow";
import { PerAccountQueue } from "../controllers/perAccountQueue";

export const systemRouter = Router();

systemRouter.get("/dauntless-status", (req, res) => {
    logger.info("Status");

    res.json({
	    "show-status": true,
	    "en": "Welcome to Mystic Paradox!",
	    "fr": "Welcome to Mystic Paradox!",
	    "it": "Welcome to Mystic Paradox!",
	    "es": "Welcome to Mystic Paradox!",
	    "de": "Welcome to Mystic Paradox!",
	    "pt": "Welcome to Mystic Paradox!",
	    "ru": "Welcome to Mystic Paradox!",
	    "ja": "Welcome to Mystic Paradox!"
    });
});

systemRouter.post("/heartbeat", (req, res) => {
    res.status(200).type("text/plain").send("20000");
});

systemRouter.post("/event", (req, res) => {
    res.status(200);
    res.json({});
});

systemRouter.get("/crash/CrashReporter/Ping", (req, res) => {
	logger.debug("Crash reporter ping (stubbed)");

	res.status(200);
	res.type("text/plain");
	res.send("OK");
});

systemRouter.post("/crash/CrashReporter/CheckReport", (req, res) => {
	logger.debug("Crash reporter check report (stubbed)");

	res.status(200);
	res.json({});
});

systemRouter.get("/survey/config", HasParadoxBackendAuth, (req, res) => {
	// [1.14.7 2026-10-03] This stub used to answer 400 with an EMPTY body, and the hub requests it
	// during player-data load (mailbox-prod.steelyard.ca/survey/config). The 1.14.7 client parses
	// every response as JSON, so a body-less error is exactly the kind of payload that produces
	// "[LogJson][Error] Json Value of type 'String' used as a 'Object'". Answer with the same empty
	// envelope the other Phoenix stubs use so the client's parse succeeds and the loader that needs
	// it can finish.
	// [1.14.7 2026-10-03] This endpoint IS the mailbox trigger config. The client's
	// "MailboxQueryTriggerSurveyEndpoint" key (0x145137AB0) points here, and the SDK gives the exact
	// struct it parses the response into:
	//     UArchonMailbox::ParsedTriggerConfig : FOnlineMailboxTriggers   (Archon_classes.hpp:22519)
	//     struct FOnlineMailboxTriggers { TArray<FOnlineMailboxTriggerData> Triggers; }
	// The client logged "JsonObjectStringToUStruct - Unable to parse json=[]" followed by
	// "Could not parse trigger config:" - i.e. it extracted nothing from the response, stringified
	// an empty array and failed to parse it as that struct. Returning the same
	// {code,message,payload} envelope every other Phoenix endpoint uses, with the Triggers array the
	// struct declares. Empty is a valid "no triggers configured" answer.
	logger.debug("Survey config (stubbed)");

	res.status(200);
	res.json({
		code: null,
		message: "OK",
		payload: {
			Triggers: []
		}
	});
});

systemRouter.post("/account/migrate", HasParadoxBackendAuth, (req, res) => {
	logger.info("Account migration (stubbed)");

	res.status(200);
	res.json({
		migration_failed: false,
		migration_finished: true
	});
});

systemRouter.post("/profile/update", HasParadoxBackendAuth, (req, res) => {
	logger.info("Leaderboard update profile (stubbed)");

	res.status(200);
	res.send();
});

// [2026-07-21] Trials results/summary page. leaderboards-prod.steelyard.ca/trials/leaderboards/* were
// unstubbed -> 404, so the post-trial "TRIAL RESULTS" page could not load its leaderboard sections.
// Shapes per the original service's endpoints.
// [2026-10-23] The boards are real now (controllers/trials.ts): the hunt server's won-trial report (POST /trials/leaderboards, the game's
// SubmitLeaderboardsInfo) is stored per player and run, and /all (world and the asker's guild), /solo, /group and the player's own best
// runs (/solo/individual, /group/individual) are ranked from it, fastest first, for the week's trial the request names.
systemRouter.post(/^\/trials\/leaderboards\/?$/i, HasParadoxBackendAuth, async (req: any, res) => {
	const Answer = await ProcessTrialsRunReport(req.body, {
		isHost: IsHostRuntimeAuth(req.AuthData),
		isGameserver: req.AuthData?.IsGameserver === true,
		session: async () => GetP2PExtension().hostWrites.session?.(req),
		authorize: (player) => RefuseUnauthorizedHostWrite(req, "TRIALS", player),
		tag: (player, summary) => TagHostWrite(req, "TRIALS", player, summary)
	});
	res.status(Answer.status).json(Answer.body);
});

systemRouter.post("/trials/leaderboards/all", HasParadoxBackendAuth, async (req: any, res) => {
	const Answer = await TrialsAllAnswer(req.body, req.AuthData?.userId);
	res.status(Answer.status).json(Answer.body);
});

systemRouter.post("/trials/leaderboards/solo/individual", HasParadoxBackendAuth, async (req: any, res) => {
	const Answer = await TrialsSoloEntryAnswer(req.body, req.AuthData?.userId);
	res.status(Answer.status).json(Answer.body);
});

// [2026-10-23] The 1.14.7 client also asks for the solo board and the group run (23 and 2 "Unstubbed route" 404s in a day).
systemRouter.post("/trials/leaderboards/solo", HasParadoxBackendAuth, async (req: any, res) => {
	const Answer = await TrialsSoloBoardAnswer(req.body);
	res.status(Answer.status).json(Answer.body);
});

systemRouter.post("/trials/leaderboards/group", HasParadoxBackendAuth, async (req: any, res) => {
	const Answer = await TrialsGroupBoardAnswer(req.body);
	res.status(Answer.status).json(Answer.body);
});

systemRouter.post("/trials/leaderboards/group/individual", HasParadoxBackendAuth, async (req: any, res) => {
	const Answer = await TrialsGroupEntryAnswer(req.body, req.AuthData?.userId);
	res.status(Answer.status).json(Answer.body);
});

// [2026-10-23] profanity-filter-prod /check (the original took no auth): the
// game rates a chat line before it shows it (141 "Unstubbed route" 404s in a day). The line is answered as clean and unchanged, which is
// what the 404 already let through; no filtering is done here.
systemRouter.post("/check", (req, res) => {
	const text = typeof req.body?.string === "string" ? (req.body.string as string).slice(0, 4096) : "";
	res.status(200).json({ rating: 0, sanitized: text, string: text });
});

systemRouter.get("/vivox/login", HasParadoxBackendAuth, (req, res) => {
	logger.info("Vivox login (stubbed)");

	res.status(404);
	res.send();
});

systemRouter.post("/motd/", HasParadoxBackendAuth, (req, res) => {
	logger.info("MOTD (stubbed)");

	res.status(204);
	res.send();
});

// [2026-10-15] GET /motd/trigger?event_name=... (motd-prod, DauntlessEndpointDocumentation/MOTD/GetTrigger.md; the capture shows no
// response body). Answered 404 on purpose, quietly: a 200 with the usual envelope made the 1.14.7 client open an EMPTY message-of-the-
// day popup (art, blank title and text, "Enter Ramsgate") after sign-in (owner, 15 Oct). The 404 is what the client always got before
// (no popup); this route only keeps it out of the "Unstubbed route" warnings. No MOTD is stored or served by this backend. The event
// name is not logged (it is client input).
systemRouter.get("/motd/trigger", HasParadoxBackendAuth, (req, res) => {
	logger.debug("MOTD trigger: no message of the day (404)");

	res.status(404).end();
});

// [2026-07-30] Now serves real persisted entitlements instead of an empty stub payload.
//
// Two changes worth calling out, both grounded in the real capture
// (DauntlessEndpointDocumentation/Auth/GetEntitlements.md) rather than guessed:
//  - the response is `{entitlements: [...]}`, the shape the live service actually returned. The old
//    stub answered `{code, message, payload: []}` - a shape this endpoint was never observed to use,
//    so a client reading `entitlements` saw nothing either way. Serving the captured shape can only
//    move it from "always empty" to "correct", but it does change the wire response, so it wants a
//    live confirmation pass (see Progress/33_PLATINUM_STORE.md).
//  - elements are `{activatedDate, duration, name}` only; our grantedAt/sourceSkuId audit fields
//    stay server-side.
systemRouter.get("/entitlementsv2", HasParadoxBackendAuth, async (req: any, res) => {
	const UserId = req.AuthData?.userId ?? "INVALID";
	// [2026-10-29] Hunt Pass reward entitlements lost to the old grant stub come back first (controllers/serverEntitlementGrants.ts).
	if (UserId !== "INVALID") await GetHuntPassRewardRestore().restore(UserId, HuntPassRewardPathFromGameData(ACTIVE_HUNTPASS_PROGRESSION_ID), Date.now());
	const Entitlements = await GetEntitlementsForUser(UserId);

	logger.debug(`Entitlements for ${UserId}: ${Entitlements.length}`);

	res.status(200);
	res.json({ entitlements: Entitlements });
});

// [2026-10-29] A game server's entitlement grant for one of its players (controllers/serverEntitlementGrants.ts): a reward's entitlement,
// such as a Hunt Pass level's cosmetic or the timed Escalation XP boost. Until now a stub that stored nothing, so those rewards were lost.
// A realm server may grant only for a player of its session (the host-write checks, kind ENTITLEMENT) and only what a reward row grants;
// a player may not grant to itself. The server reads only that the reply is valid; the answer stays the stub's.
systemRouter.post("/entitlementv2/:userId", HasParadoxBackendAuth, async (req: any, res) => {
	const UserId = String(req.params.userId);
	const AuthData = req.AuthData;
	const IsHostWrite = IsHostRuntimeAuth(AuthData) && AuthData?.IsGameserver !== true;
	const Actor = IsHostWrite ? `host:${AuthData?.p2pSessionId ?? "-"}` : AuthData?.IsGameserver === true ? "gameserver" : `player:${AuthData?.userId ?? "-"}`;
	if (!IsHostWrite && AuthData?.IsGameserver !== true) {
		logger.warn(`[ServerEntitlement] refused a grant from a player actor=${Actor} target=${UserId}`);
		res.status(403).json({ code: "ENTITLEMENT_GRANT_DENIED", message: "Only a game server grants entitlements.", payload: null });
		return;
	}
	if (IsHostWrite) {
		const Denied = await RefuseUnauthorizedHostWrite(req, "ENTITLEMENT", UserId);
		if (Denied !== undefined) {
			res.status(Denied.status).json(Denied.body);
			return;
		}
	}
	const Judged = JudgeServerEntitlementGrant(req.body, RewardEntitlementRulesFromGameData());
	if (!Judged.ok) {
		const Named = IsValidEntitlementName(req.body?.entitlement) ? req.body.entitlement : "<invalid>";
		LogServerEntitlementGrant(UserId, Named, Number(req.body?.duration ?? 0) || 0, Judged.reason, Actor);
		// [2026-11-01] A refused grant is answered OK with nothing stored (the old stub's answer). A quest whose reward carries an
		// entitlement that no reward row lists (the first quest's ent_daily_ssk01_plat, 48 h) treats a refusal as an unfinished quest:
		// it retried every few seconds, paying its Rams each time, and never completed. Only a malformed body is still refused.
		if (Judged.reason === "bad_body") {
			res.status(403).json({ code: "ENTITLEMENT_NOT_GRANTABLE", message: "This entitlement is not a reward a server may grant.", payload: null });
			return;
		}
		res.status(200).json({ code: null, message: "OK", payload: [] });
		return;
	}
	try {
		const Outcome = await GetServerEntitlementGrants().grant(UserId, Judged.name, Judged.duration, Date.now());
		LogServerEntitlementGrant(UserId, Judged.name, Judged.duration, Outcome, Actor);
		if (IsHostWrite) await TagHostWrite(req, "ENTITLEMENT", UserId, { entitlement: Judged.name, duration: Judged.duration, outcome: Outcome });
		res.status(200).json({ code: null, message: "OK", payload: [] });
	} catch (error) {
		logger.error(`[ServerEntitlement] grant failed user=${UserId} entitlement=${Judged.name}: ${error instanceof Error ? error.message : String(error)}`);
		res.status(500).json({ code: "ENTITLEMENT_GRANT_FAILED", message: "The entitlement could not be granted.", payload: null });
	}
});

systemRouter.get(["/playertreatments", "/playertreatments/", "/playertreatments/:userId"], HasParadoxBackendAuth, (req, res) => {
	logger.debug("Cohorts (stubbed)");

	// [1.14.7 TEST 2026-10-03] The hub logs "[LogJson][Error] Json Value of type 'String' used as a
	// 'Object'" three times while loading player data, and this is the only response in the whole
	// backend whose entries are bare STRINGS. Testing attribution with an empty array; if the JSON
	// errors disappear, this payload is the source and the correct entry shape can then be
	// determined from the client's own parser. COHORT_TREATMENT_LEGACY=1 restores the 1.12 array.
	// MEASURED (round 13): emptying this array did NOT remove the JSON errors - they stayed at 6 -
	// so the cohorts payload is NOT their source. The 1.12 treatment is kept.
	const LegacyTreatments = (process.env.COHORT_TREATMENT_LEGACY ?? "1") === "1"
		? ["CohortTreatment.Dojo.B"]
		: [];

	res.status(200);
	res.json({
		treatments: LegacyTreatments
	});
});

// Escalation season progress.
//
// Only the GET was ever registered, so every POST from the gameserver 404'd. That is not
// harmless: the hunt server retries on a ~30s timer for the whole match and logs
//   LogPhoenixEscalation Error  FOnlineEscalationPhoenix::OnSetSeasonalEscalationComplete
//                              - OnlinePhoenix::Parse failed - Message: NotFound
//   ArchonLog        Error  UPlayerEscalationSeasonData::TryUpdateBackendData - request to
//                              persist escalation data failed
// (14 occurrences in the 2026-07-25 escalation repro, port8788_hunt.log). Escalation progress
// was being read and never written back.
//
// State is persisted in Mongo per {userId, seasonId}; it survives metagame restarts and is
// shared by every backend instance. The 1.12 SDK/Ghidra serializer confirms these five exact
// response fields (escalation_level, next_level_xp, talents_progress, unlock_progress,
// update_version).
systemRouter.get("/escalation/:escalationSeason/:userId", HasParadoxBackendAuth, async (req, res) => {
	const EscalationSeason = String(req.params.escalationSeason);
	const UserId = String(req.params.userId);
	if (!IsAuthorizedEscalationReader((req as any).AuthData, UserId)) {
		logger.warn(`Rejected cross-account escalation read actor=${(req as any).AuthData?.userId ?? "unknown"} target=${UserId}`);
		res.status(403).send();
		return;
	}

	const Stored = await GetEscalationProgress(UserId, EscalationSeason);

	logger.debug(`Escalation Configuration for season ${EscalationSeason} user ${UserId} `
		+ `(level=${Stored.escalation_level}, version=${Stored.update_version})`);

	res.status(200);
	res.json({
		code: null,
		message: "OK",
		payload: Stored
	});
});

// [2026-10-13 realms S3] The host-write twin of controllers/escalationProgress.ts SaveEscalationProgress (same compare-and-
// retry on the stored version), merging with MergeHostEscalationProgress so a host can only add to the stored progress.
// Kept here because it is the only caller; the dedicated path above and its controller are untouched.
// [2026-10-13 realms S3 limits] With game-data/escalation_tuning.json the merge judges the write against the season's real
// limits instead (talents replaced by a valid build, level / XP / unlocks bounded; see escalationProgress.ts). Read once at
// startup; a missing or rejected file leaves the never-lower merge, and the log line says which.
const HOST_ESCALATION_SAVE_ATTEMPTS = 8;

const EscalationLimitsAtStart = GetEscalationTuning();
if (EscalationLimitsAtStart.status === "loaded") {
	logger.info(`[Escalation] host write limits loaded for ${EscalationLimitsAtStart.tuning?.seasons.size ?? 0} seasons`);
}
else if (EscalationLimitsAtStart.status === "missing") {
	logger.info("[Escalation] game-data/escalation_tuning.json not found: host escalation writes keep the never-lower merge");
}
else {
	logger.warn(`[Escalation] game-data/escalation_tuning.json rejected (${EscalationLimitsAtStart.problem}): host escalation writes keep the never-lower merge`);
}

async function SaveHostEscalationProgress(UserId: string, SeasonId: string, Update: EscalationSeasonProgressUpdate, Limits: EscalationTuning | undefined) {
	const Repository = GetRepositories().escalationProgress;
	for (let Attempt = 0; Attempt < HOST_ESCALATION_SAVE_ATTEMPTS; Attempt++) {
		const Previous = await Repository.get(UserId, SeasonId);
		const { record, summary } = MergeHostEscalationProgress(UserId, SeasonId, Previous, Update, new Date().toISOString(), Limits);
		const Saved = await Repository.saveIfVersion(record, Previous?.updateVersion);
		if (Saved !== undefined) return { payload: RecordToEscalationPayload(Saved), summary };
	}
	throw new Error(`Host escalation progress save remained contended for ${UserId}/${SeasonId}`);
}

systemRouter.post("/escalation/:escalationSeason/:userId", HasParadoxBackendAuth, async (req, res) => {
	const EscalationSeason = String(req.params.escalationSeason);
	const UserId = String(req.params.userId);
	const AuthData = (req as any).AuthData;
	// [2026-10-13 realms S3] A player-host runtime (Paradox-account realm) may write too, through the hostWrites hooks and
	// a merge that never lowers stored progress and, with the season tuning table, keeps it within the game's limits
	// (MergeHostEscalationProgress). Everyone else is judged as before.
	const IsHostWrite = !IsAuthorizedEscalationWriter(AuthData, UserId) && IsHostEscalationWriter(AuthData);
	if (!IsAuthorizedEscalationWriter(AuthData, UserId) && !IsHostWrite) {
		logger.warn(`Rejected cross-account or player-host escalation write actor=${(req as any).AuthData?.userId ?? "unknown"} target=${UserId}`);
		res.status(403).send();
		return;
	}
	if (IsHostWrite) {
		const Denied = await GetP2PExtension().hostWrites.authorize(req, "ESCALATION", UserId);
		if (Denied !== undefined) {
			logger.warn(`Rejected host escalation write actor=${AuthData?.userId ?? "unknown"} target=${UserId}`);
			res.status(Denied.status).json(Denied.body);
			return;
		}
	}
	// [2026-10-13 realms S3 limits] A season the game has no table for cannot be real progress: refused like the hooks'
	// denials (403, same envelope, nothing stored or tagged) rather than ignored with a 200, so a tampered host sees the refusal.
	// Judged after the hooks, so a host that may not write this account learns nothing about seasons.
	const Limits = IsHostWrite ? GetEscalationTuning().tuning : undefined;
	if (IsHostWrite && !IsHostEscalationSeasonAllowed(Limits, EscalationSeason)) {
		logger.warn(`Rejected host escalation write for unknown season ${JSON.stringify(EscalationSeason.slice(0, 64))} actor=${AuthData?.userId ?? "unknown"} target=${UserId}`);
		res.status(403).json({ code: "ESCALATION_SEASON_UNKNOWN", message: "This escalation season is not known.", payload: null });
		return;
	}

	// The gameserver posts the season data it wants persisted. Take the fields we model and keep
	// the previous value for anything it omitted, so a partial write cannot wipe progress.
	const Body = (req.body ?? {}) as EscalationSeasonProgressUpdate;
	let Updated;
	if (IsHostWrite) {
		const Saved = await SaveHostEscalationProgress(UserId, EscalationSeason, Body, Limits);
		Updated = Saved.payload;
		await GetP2PExtension().hostWrites.record(req, { kind: "ESCALATION", targetUserId: UserId, summary: { season: EscalationSeason, ...Saved.summary } });
		if (Saved.summary.levelXpRejected !== undefined || Saved.summary.talentsRejected !== undefined) {
			logger.warn(`Host escalation write partly refused season=${EscalationSeason} user=${UserId} `
				+ `levelXp=${Saved.summary.levelXpRejected ?? "ok"} talents=${Saved.summary.talentsRejected ?? "ok"}`);
		}
	}
	else {
		Updated = await SaveEscalationProgress(UserId, EscalationSeason, Body);
	}

	logger.info(`Escalation progress saved season=${EscalationSeason} user=${UserId} `
		+ `level=${Updated.escalation_level} version=${Updated.update_version}`);

	// Same envelope as the GET - OnSetSeasonalEscalationComplete parses the response, and a
	// shape it cannot read is what produced the "Parse failed" error even when the status was OK.
	res.status(200);
	res.json({
		code: null,
		message: "OK",
		payload: Updated
	});
});

systemRouter.get("/eventstats/", HasParadoxBackendAuth, (req, res) => {
	logger.debug("Event stats (stubbed)");

	res.status(200);
	res.json({
		stats: []
	});
});

// [1.14.7 2026-10-03] Every hunt pass path in the captured/vendored progression config has a window that
// ended years ago (the newest pass windows are 2024-2025), and UArchonGameInstance::FindActiveHuntPassRow
// picks the active pass by date:
//     if (start < UtcNow() && UtcNow() <= end)  -> store the active row
//     else if (end < UtcNow())                  -> keep a future candidate
// With every window in the past it resolves NOTHING (measured: gameInstance+0x6d0 stays null), so the
// hunt pass component falls back to 'none', the hunt_pass_season_table lookup uses row 'None', the bounty
// component cannot get season dates, and the hub leaves the map. Only ExperienceTrack_* / Linked_Slayer_Slot_2
// cover the present in the served config - no hunt pass does.
//
// This rewrites the windows of the paths that are hunt passes (eventpass_*/d24_*/season*), which is the same
// class of fix as the bounty grant windows. Tracks are left untouched because they already cover now.
//
// [1.14.7 2026-10-08] Only the ACTIVE pass may cover the present. Widening every hunt-pass path (the 10-03
// version) made 67 passes current at once and the client settled on an old one: it showed a 2020 pass and
// requested the season10a pass/rank SKUs instead of season43's. Now the active pass (the id GET /huntpass
// serves) gets the open window, every other pass keeps its captured window clamped so it has ended (this
// includes season19's local 2099 edit), and the recent-season placeholders get a future window so their
// lookups succeed without being current.
const HUNT_PASS_WINDOW_START = "2019-01-01T00:00:00+00:00";
const ENDED_PASS_WINDOW_END = "2024-12-03T00:00:00+00:00";      // the live service's last pass cutoff

// [1.14.7 2026-10-08] The active pass gets a ROLLING 12-week window, not 2019-2099. The client builds the
// Challenges "Week N" list (each week with its challenge rows) from the active season's window, so an 80-year
// window made every bounty-board open (U) construct hundreds-to-thousands of week entries: 50-80k script calls
// per open, a multi-second freeze, and gigabytes that were never returned (the client reached 19 GB after five
// opens). Live passes ran 84 days starting Thursday 17:00 UTC (season24..26); the cycle is anchored on
// season27's real start, so the window always covers the present and never spans more than 12 weeks.
// [2026-10-13 realms S3 limits] The window arithmetic now lives in ../seasonWindow (cooldownState.ts and bountyState.ts
// bound a host's writes by it and cannot import this router); ActiveSeasonWindow is still exported from here.
export { ActiveSeasonWindow };
const FUTURE_PASS_WINDOW_START = "2099-01-02T00:00:00+00:00";
const FUTURE_PASS_WINDOW_END = "2099-12-31T00:00:00+00:00";

function IsHuntPassProgressionId(Id: unknown): boolean {
    if (typeof Id !== "string") return false;
    return /^(eventpass_|d24_|season)/i.test(Id);
}

export function GetServedHuntPassId(): string {
    return (process.env.GAMESERVER_HUNTPASS_ID ?? ACTIVE_HUNTPASS_PROGRESSION_ID).trim();
}

// [1.14.7 2026-10-03] MEASURED root cause of the active-hunt-pass failure. The client iterates the game's
// HuntPassSeasonDataTable (113 rows, read live from gameInstance+0x6e0): the newest rows are
// season43..season50 and those are the ones with the "enabled" byte set to 1 (the older ones are 0). For
// each enabled row it asks the cached progression config for that row's window, keyed by the season id.
// Our served config has season ids only up to the season12 era - there is NO season43..season50 - so every
// lookup fails, no row is active, the hunt pass component falls back to 'none', the season table lookup
// uses row 'None', the bounty component cannot get season dates and the hub leaves the map.
// This adds a path for each recent season, cloned from the active path. GAMESERVER_RECENT_SEASONS overrides
// the id list (comma separated).
const DEFAULT_RECENT_SEASONS = ["season43", "season44", "season45", "season46", "season47", "season48", "season49", "season50"];

export function WidenHuntPassWindows(Config: any): any {
    if ((process.env.GAMESERVER_WIDEN_HUNTPASS_WINDOWS ?? "1") === "0") return Config;
    const Paths = Config?.payload?.paths;
    if (!Array.isArray(Paths)) return Config;
    const ActiveId = GetServedHuntPassId();
    const Now = Date.now();
    let Opened = 0;
    let Ended = 0;
    for (const Path of Paths) {
        if (!Path || !IsHuntPassProgressionId(Path.progression_id)) continue;
        if (Path.progression_id === ActiveId) {
            const Window = ActiveSeasonWindow(Now);
            Path.start_date = Window.start;
            Path.end_date = Window.end;
            Opened++;
            continue;
        }
        const End = Date.parse(Path.end_date);
        if (!Number.isFinite(End) || End > Now) {
            Path.end_date = ENDED_PASS_WINDOW_END;
            const Start = Date.parse(Path.start_date);
            if (!Number.isFinite(Start) || Start >= Date.parse(ENDED_PASS_WINDOW_END)) Path.start_date = HUNT_PASS_WINDOW_START;
            Ended++;
        }
    }
    const Window = ActiveSeasonWindow(Now);
    logger.info(`Hunt pass windows: '${ActiveId}' ${Window.start}..${Window.end} (${Opened} path), ${Ended} other pass windows clamped to have ended`);
    if (Opened === 0) logger.warn(`Hunt pass windows: the active pass '${ActiveId}' is not in the progression config`);

    // Add the newest seasons the game's table exposes (see the block comment) so the window lookup for an
    // ENABLED row can succeed. They copy the active track's shape and get a future window, so they resolve
    // without competing with the active pass.
    const RecentSeasons = (process.env.GAMESERVER_RECENT_SEASONS ?? DEFAULT_RECENT_SEASONS.join(","))
        .split(",").map((s) => s.trim()).filter((s) => s.length > 0);
    const Template = Paths.find((P: any) => P?.progression_id === ActiveId)
        ?? Paths.find((P: any) => P && typeof P.progression_id === "string" && /^season/i.test(P.progression_id));
    if (Template) {
        const Existing = new Set(Paths.map((P: any) => P?.progression_id));
        const Added: string[] = [];
        for (const SeasonId of RecentSeasons) {
            if (Existing.has(SeasonId)) continue;
            const Clone = JSON.parse(JSON.stringify(Template));
            Clone.progression_id = SeasonId;
            Clone.start_date = FUTURE_PASS_WINDOW_START;
            Clone.end_date = FUTURE_PASS_WINDOW_END;
            Paths.push(Clone);
            Added.push(SeasonId);
        }
        if (Added.length > 0) {
            logger.info(`Progression config: added ${Added.length} recent season paths with future windows (${Added.join(", ")})`);
        }
    } else {
        logger.warn("Progression config: no season template found; recent seasons not added");
    }

    return Config;
}

systemRouter.get("/progression/config", HasParadoxBackendAuth, (req, res) => {
	logger.info("Progression Config (stubbed)");

	res.status(200);
	res.json(WidenHuntPassWindows(JSON.parse(JSON.stringify(progressionconfig))));
});

// [1.14.7 2026-10-03] GET /config on the Gauntlet host.
//
// The 1.14.7 client asks gauntlet-prod.steelyard.ca/config while loading player data:
//   [LogOnline][Error] QueryTriggerConfig failed:
//   [LogPhoenixGauntlet][Error] FOnlineGauntletPhoenix::OnGetSeasonDataComplete - OnlinePhoenix::Parse failed - Message: NotFound
// There was no route for it, so it returned 404 and the Gauntlet/season loader never completed -
// which fails the whole player-data aggregation (UArchonLoadManager::LoadFailed at +66s) and then
// the map reload ("LoadMap: failed to Listen"), leaving the hub no longer listening.
// The archived 1.12 Metagame logs contain no gauntlet requests at all, so this is a 1.14.7-only
// contract. Stubbed here with the same envelope the other Phoenix stubs use; the exact 1.14.7
// payload shape is being probed against the client's own parser log.
systemRouter.get("/config", HasParadoxBackendAuth, (req: any, res, next) => {
    const originHost = String(req.originHost ?? "");
    if (!originHost.includes("gauntlet")) {
        next();
        return;
    }
    logger.info(`Gauntlet config requested by ${originHost} (1.14.7 stub)`);
    // [1.14.7 PROBE 2026-10-03] Ghidra has NO function defined anywhere in the Gauntlet module
    // (0x140DD59AF / 0x140DF2649 are inside .text but unanalyzed), so its parser cannot be
    // decompiled for a field list the way the character parser was. Probing instead with the
    // sibling contract this backend already serves successfully - the Escalation payload fields
    // (escalation_level, next_level_xp, talents_progress, unlock_progress, update_version) - plus
    // the gauntlet_id field the client itself references (0x14512EEC0). The client's own parse log
    // is the oracle: any change in its message tells us whether this endpoint is the one it wants.
    // [2026-10-16] The shape OnGetSeasonDataComplete parses: {gauntlet_id, start_at, end_at} (gauntletPayloads.ts). The probe's
    // Escalation fields were never read, and without the dates the season had ended in year 1. GAUNTLET_CONFIG_PROBE=0 still serves {}.
    // [2026-10-18] With Gauntlet on (or on for testers) the running season (gauntlet/gauntletSeason.ts); otherwise the stub season.
    const Season = GauntletModeOf() !== "off" ? GauntletSeasonNow() : undefined;
    const ProbePayload = Season !== undefined ? GauntletSeasonConfigPayload(Season)
        : (process.env.GAUNTLET_CONFIG_PROBE ?? "1") === "1" ? GauntletConfigPayload(Date.now()) : {};
    res.status(200);
    res.json({
        code: null,
        message: "OK",
        payload: ProbePayload
    });
});

// [1.14.7 2026-10-03] Gauntlet (seasonal mode) endpoint family.
//
// The 1.14.7 client requests these on gauntlet-prod.steelyard.ca while loading player data and
// each one previously 404'd, so every FOnlineGauntletPhoenix completion logged
// "OnlinePhoenix::Parse failed - Message: NotFound" and the Gauntlet/season loader never
// completed - which fails the whole player-data aggregation and then the map reload:
//   GET /config                              -> served by the stub above
//   GET /progression/{season}/{userId}       -> OnGetProgressionComplete
//   GET /rewards/personal/{season}/{userId}  -> OnGetPersonalLevelComplete
//   GET /rewards/guild/{season}/{userId}     -> OnGetGuildRewardsLevelComplete
//   GET /leaderboard/get_leaderboard/...     -> OnGetLeaderboardComplete
// The archived 1.12 Metagame logs contain no gauntlet requests, so there is no 1.12 shape to
// copy. These stubs return the same envelope every other Phoenix stub uses; the client's own
// parser log is the oracle for refining the payloads. Every handler passes through with next()
// for any other origin host, so no existing route is shadowed.
const GauntletEnvelope = (payload: Record<string, unknown> | number | unknown[] | object) => ({
    code: null,
    message: "OK",
    payload
});

function IsGauntletOrigin(req: any): boolean {
    return String(req.originHost ?? "").includes("gauntlet");
}

// NOTE: the client requests these with an EMPTY season segment ("/progression//INVALID"), so
// named ":season" parameters never match (Express params are non-empty). Regex routes are used so
// the empty segment is accepted - that is the whole reason the first attempt still 404'd. They are case-insensitive
// ("i") like Express's string routes, so an upper-case path still meets HasParadoxBackendAuth here.
systemRouter.get(/^\/progression\/([^/]*)\/([^/]+)$/i, HasParadoxBackendAuth, async (req: any, res, next) => {
    if (!IsGauntletOrigin(req)) { next(); return; }
    const First = String(req.params[0] ?? "");
    const Second = String(req.params[1] ?? "");
    // [2026-10-18] Level access: GET /progression/level_access/<season>?account_id=<id>[&account_id=...] (one per party member), asked by
    // the client itself. The party's access (its lowest member's); 0 without a season or when Gauntlet is off for a member.
    if (First.toLowerCase() === "level_access") {
        const Raw = req.query?.account_id;
        const Accounts = [...new Set((Array.isArray(Raw) ? Raw : Raw === undefined ? [] : [Raw]).map(String)
            .filter((id: string) => id.length > 0 && id.length <= 64))];
        const Caller = req.AuthData?.userId;
        const Trusted = req.AuthData?.IsGameserver === true || IsHostRuntimeAuth(req.AuthData);
        const Access = Accounts.length > 0 && (Trusted || (typeof Caller === "string" && Accounts.includes(Caller)))
            ? await GauntletLevelAccess(Second, Accounts) : 0;
        logger.info(`Gauntlet level access season='${Second}' accounts=${Accounts.length} -> ${Access}`);
        res.status(200).json(GauntletEnvelope(Access));
        return;
    }
    // [2026-10-18] One player's progression in the running season; also settles their faded Crests after a season.
    const Season = GauntletModeOf() !== "off" ? GauntletSeasonNow() : undefined;
    if (Season !== undefined && First === Season.gauntletId && Second !== "INVALID") {
        await SettleGauntletWallet(Second);
        const Record = await GauntletRecordNow(Second);
        res.status(200).json(GauntletEnvelope(GauntletProgressionAnswer(Record, await GuildLevelNow(Second))));
        return;
    }
    logger.info(`Gauntlet progression requested season='${First}' user='${Second}' (stub)`);
    res.status(200).json(GauntletEnvelope(GauntletProgressionPayload(First)));
});

systemRouter.get(/^\/rewards\/personal\/([^/]*)\/([^/]+)$/i, HasParadoxBackendAuth, (req: any, res, next) => {
    if (!IsGauntletOrigin(req)) { next(); return; }
    logger.info(`Gauntlet personal rewards requested season='${req.params[0]}' user='${req.params[1]}' (1.14.7 stub)`);
    res.status(200).json(GauntletEnvelope({}));
});

systemRouter.get(/^\/rewards\/guild\/([^/]*)\/([^/]+)$/i, HasParadoxBackendAuth, async (req: any, res, next) => {
    if (!IsGauntletOrigin(req)) { next(); return; }
    // [2026-11-07] The guild reward level: the highest guild milestone whose Crest this player claimed (controllers/gauntlet.ts).
    if (GauntletModeOf() !== "off" && GauntletSeasonNow() !== undefined) {
        const Level = await GauntletGuildRewardLevel(String(req.params[0] ?? ""), String(req.params[1] ?? ""));
        logger.info(`Gauntlet guild reward level season='${req.params[0]}' user='${req.params[1]}' -> ${Level}`);
        res.status(200).json(GauntletEnvelope(Level));
        return;
    }
    logger.info(`Gauntlet guild rewards requested season='${req.params[0]}' user='${req.params[1]}' (1.14.7 stub)`);
    res.status(200).json(GauntletEnvelope(GauntletGuildRewardsPayload()));
});

// NOTE: Express 5 (path-to-regexp v6+) rejects a bare "*" route; use an explicit regex so this
// keeps working regardless of the path that follows.
systemRouter.get(/^\/leaderboard\/get_leaderboard\/?([^/]*)/i, HasParadoxBackendAuth, async (req: any, res, next) => {
    if (!IsGauntletOrigin(req)) { next(); return; }
    // [2026-11-07] Per guild (the original board): each guild with its best member's level and time left (controllers/gauntlet.ts).
    if (GauntletModeOf() !== "off" && GauntletSeasonNow() !== undefined) {
        const Board = await GauntletLeaderboard(String(req.params[0] ?? ""));
        logger.info(`Gauntlet leaderboard season='${String(req.params[0] ?? "")}' -> ${Board.length} entries`);
        res.status(200).json(GauntletEnvelope(Board));
        return;
    }
    logger.info(`Gauntlet leaderboard requested (stub)`);
    res.status(200).json(GauntletEnvelope(GauntletLeaderboardPayload()));
});

// [2026-10-18] The hunt server's level-completed report (GauntletEndedLevelEndpoint = PUT /process_run in the game's config): the game's
// FGauntletLevelSuccessData (season id, the session's players, the level, the time left, extra data with a session id). Its JSON keys are
// not decoded yet, so the known candidates are all read and every report is logged with its keys. A realm host may report only its
// own Gauntlet hunt's approved level for players of that hunt (a GAUNTLET host write per player, tagged); a gameserver key is trusted
// like a dedicated server. Each session counts once per player.
systemRouter.put(/^\/process_run\/?$/i, HasParadoxBackendAuth, async (req: any, res, next) => {
    if (!IsGauntletOrigin(req)) { next(); return; }
    const Answer = await ProcessGauntletRunReport(req.body, {
        isHost: IsHostRuntimeAuth(req.AuthData),
        isGameserver: req.AuthData?.IsGameserver === true,
        session: async () => GetP2PExtension().hostWrites.session?.(req),
        authorize: (player) => RefuseUnauthorizedHostWrite(req, "GAUNTLET", player),
        tag: (player, summary) => TagHostWrite(req, "GAUNTLET", player, summary)
    });
    res.status(Answer.status).json(Answer.body);
});

// [2026-11-07] The Research Lab's "Claim rewards" (GauntletGrantGuildRewardsEndpoint = POST /rewards/guild {account_id, gauntlet_id}): one
// Crest per unclaimed guild milestone (controllers/gauntlet.ts), answered as the list of rewards paid now. Only for the caller's own
// account (a body naming another account is refused); the guild Crests of a player in no guild are none.
systemRouter.post(/^\/rewards\/guild\/?$/i, HasParadoxBackendAuth, async (req: any, res, next) => {
    if (!IsGauntletOrigin(req)) { next(); return; }
    const Caller = typeof req.AuthData?.userId === "string" ? req.AuthData.userId : "";
    const Named = typeof req.body?.account_id === "string" ? req.body.account_id : Caller;
    const SeasonId = typeof req.body?.gauntlet_id === "string" ? req.body.gauntlet_id : "";
    if (Caller === "" || Named !== Caller || GauntletModeOf() === "off") {
        logger.info(`[Gauntlet] guild rewards claim refused caller=${Caller || "-"} named=${Named || "-"} -> nothing paid`);
        res.status(200).json(GauntletEnvelope([]));
        return;
    }
    res.status(200).json(GauntletEnvelope(await ClaimGauntletGuildRewards(Caller, SeasonId)));
});

systemRouter.get("/huntpass/:userId", HasParadoxBackendAuth, (req: any, res) => {
	// [1.14.7 2026-10-03] This was the ONLY route in the backend returning a scalar payload
	// ("payload": "season19") while every other Phoenix response carries an object - exactly the
	// shape that makes a client log "[LogJson][Error] Json Value of type 'String' used as a
	// 'Object'". HuntPassComponent is also one of the six loaders that never complete on 1.14.7.
	// The season id belongs INSIDE an object; the exact 1.14.7 field set is still being determined
	// from the client's parser, so this returns the same empty envelope as the other stubs.
	logger.info("Huntpass (stubbed)");

	// [1.14.7 2026-10-03] The client parses this response with huntpass_id (verified: FUN_141dbd260
	// reads "huntpass_id" - string 0x1454FA8B8 - alongside "main_screen" and the states
	// huntpass_preview/selected/active/purchase). This route used to return "season" instead, so the
	// client's season id stayed EMPTY, and the hub then logged:
	//   [LogDataTable][Warning] UDataTable::FindRow : '' requested invalid row 'None'
	//       from DataTable '/Game/Gameplay/hunt_pass/hunt_pass_season_table...'
	//   [bounty_bpc] UBountyComponent::ServerInitializeBounties() - failed to get season dates for player
	//   -> Disconnect Error Message -> LeavingMap
	// The id must also exist as a row of the HuntPassSeasonDataTable (113 rows on 1.14.7, only season43..50
	// enabled). The row name in the warning is the oracle for whether this id is accepted.
	// [1.14.7 2026-10-08] Defaults to the active pass (season43) so the client, the XP grants and the
	// prestige earn gate all name the same track; GAMESERVER_HUNTPASS_ID still overrides.
	const HuntPassId = GetServedHuntPassId();

	logger.info(`Huntpass (stubbed) -> huntpass_id=${HuntPassId}`);

	res.status(200);
	res.json({
        code: null,
        message: "OK",
        payload: {
            huntpass_id: HuntPassId,
            season: HuntPassId
        }
    });
});

// [2026-10-10] Per-account cooldowns, persisted in Mongo (src/cooldownState.ts). These were stubs: the GET answered an
// empty payload and the PUT discarded every save, so the daily bounty's and the patrol bonus's once-per-period gates
// never found their cooldown and fired on every arrival (38_ section 19.7). MYSTICPARADOX_COOLDOWN_PERSISTENCE=off
// restores the stubs.
const COOLDOWN_PERSISTENCE = !/^(0|false|off|no)$/i.test(process.env.MYSTICPARADOX_COOLDOWN_PERSISTENCE ?? "");
const COOLDOWN_NO_PLAYER = "INVALID";

systemRouter.get("/cooldown/:userId", HasParadoxBackendAuth, async (req: any, res) => {
	const UserId = String(req.params.userId);
	if (!IsAuthorizedCooldownReader(req.AuthData, UserId)) {
		logger.warn(`Rejected cross-account cooldown read actor=${req.AuthData?.userId ?? "unknown"} target=${UserId}`);
		res.status(403).send();
		return;
	}
	if (!COOLDOWN_PERSISTENCE || UserId === COOLDOWN_NO_PLAYER) {
		MonitorCooldownLoad(UserId, MonitorSourceOf(req.AuthData), [], COOLDOWN_PERSISTENCE ? "no-player sentinel" : "persistence off (stub)");
		res.status(200).json({ code: null, message: "OK", payload: {} });
		return;
	}
	const { payload, list, record } = await GetCooldownState(UserId);
	MonitorCooldownLoad(UserId, MonitorSourceOf(req.AuthData), list, `stored version=${record?.updateVersion ?? 0}, served as an id->date map`);
	res.status(200).json({ code: null, message: "OK", payload });
});

systemRouter.put("/cooldown/batch/:userId", HasParadoxBackendAuth, async (req: any, res) => {
	const UserId = String(req.params.userId);
	// [2026-10-13 realms S3] A player-host runtime may save cooldowns too (hostWrites hooks), but only later than the stored
	// date (MergeHostCooldownState); dedicated servers and everyone else are judged as before.
	const IsHostWrite = !IsAuthorizedCooldownWriter(req.AuthData) && IsHostCooldownWriter(req.AuthData);
	if (!IsAuthorizedCooldownWriter(req.AuthData) && !IsHostWrite) {
		logger.warn(`Rejected cooldown write without gameserver authority actor=${req.AuthData?.userId ?? "unknown"} target=${UserId}`);
		res.status(403).send();
		return;
	}
	if (!COOLDOWN_PERSISTENCE || UserId === COOLDOWN_NO_PLAYER) {
		MonitorCooldownSave(UserId, MonitorSourceOf(req.AuthData), req.body, COOLDOWN_PERSISTENCE ? "no-player sentinel, not stored" : "persistence off (stub), not stored");
		res.status(200).json({ code: null, message: "OK", payload: {} });
		return;
	}
	if (IsHostWrite) {
		const Denied = await GetP2PExtension().hostWrites.authorize(req, "COOLDOWN", UserId);
		if (Denied !== undefined) {
			logger.warn(`Rejected host cooldown write actor=${req.AuthData?.userId ?? "unknown"} target=${UserId}`);
			res.status(Denied.status).json(Denied.body);
			return;
		}
	}
	try {
		const { payload, record, changes } = await (IsHostWrite ? SaveCooldowns(UserId, req.body, { hostRules: true }) : SaveCooldowns(UserId, req.body));
		MonitorCooldownSave(UserId, MonitorSourceOf(req.AuthData), req.body, `stored -> ${record.entries.length} cooldown(s) version=${record.updateVersion}`
			+ (changes ? ` host: added=${changes.addedCount} raised=${changes.raisedCount} unchanged=${changes.unchanged} keptLater=${changes.keptLaterCount} droppedNew=${changes.droppedNew}` : ""));
		if (IsHostWrite) await GetP2PExtension().hostWrites.record(req, { kind: "COOLDOWN", targetUserId: UserId, summary: { route: "batch", ...(changes ?? {}), version: record.updateVersion } });
		res.status(200).json({ code: null, message: "OK", payload });
	}
	catch (Err) {
		if (Err instanceof CooldownSaveValidationError) {
			MonitorCooldownSave(UserId, MonitorSourceOf(req.AuthData), req.body, `REJECTED ${Err.message}`);
			res.status(400).json({ code: null, message: "Bad Request", payload: {} });
			return;
		}
		throw Err;
	}
});

// [2026-10-10] StartCooldownEndpoint: one cooldown started at the backend's now - a harvested Ramsgate sprout
// (UPlayerGatherableComponent::OnGatherableHarvested 0x141A6DDE0, id = node GUID) or UCooldownComponent::StartCooldown.
// It 404'd before, so no sprout harvest was ever saved. Registered after the batch route, and the handlers also skip
// "/cooldown/batch/<uid>" themselves. Unlike the routes above it never answers 200 without storing: persistence off
// -> 503, INVALID -> 400, because a 2xx makes the server pay the harvest (controllers/cooldowns.ts).
const StartCooldownRoute = StartCooldownHandlers(HasParadoxBackendAuth, { persistence: COOLDOWN_PERSISTENCE, noPlayerUserId: COOLDOWN_NO_PLAYER });
systemRouter.put("/cooldown/:userId/:cooldownId", ...StartCooldownRoute);
systemRouter.post("/cooldown/:userId/:cooldownId", ...StartCooldownRoute);

systemRouter.get("/bounty/game-data", HasParadoxBackendAuth, (req: any, res) => {
	logger.info("Bounty game data (stubbed)");

	res.status(200);
	res.json({
    code: null,
    message: "OK",
    payload: {
      max_slots: 4,
      num_draft_options: 3,
      num_spicy_options: 1,
      bounty_token_id: "TOKEN_BOUNTY_DRAFT",
      premium_bounty_token_id: "TOKEN_BOUNTY_DRAFT_PREMIUM",
      num_tokens_hp_start: 4,
      num_tokens_per_day: 0,
      bounty_token_grant_hour: 0,
      history_length: 10,
      bronze_count: 9,
      silver_count: 3,
      gold_count: 1,
      new_season_reset_bounties: false,
      bounty_data: [],
      item_grant_data: [],
      token_rollover_warning_days: 1000,
      automatic_draft: false,
      automatic_claim: false,
      delete_claimed_bounties: false,
    },
  });
});

// [2026-10-10] Per-account bounty state, persisted in Mongo (src/bountyState.ts has the wire shape and merge rules).
// These routes were stubs that discarded every save, so each arrival re-seeded the season challenges at progress 0
// and auto-drafted the daily bounty again (38_ section 19.4). The GET also masks /bounty/game-data above only for the
// literal id "game-data", which is registered first. MYSTICPARADOX_BOUNTY_PERSISTENCE=off restores the stubs.
const BOUNTY_PERSISTENCE = !/^(0|false|off|no)$/i.test(process.env.MYSTICPARADOX_BOUNTY_PERSISTENCE ?? "");
const BOUNTY_NO_PLAYER = "INVALID";

// [2026-10-13 realms S3 limits] The host-write twin of controllers/bounty.ts SaveBountyState (same one-at-a-time-per-account
// queue and compare-and-retry on the stored version), merging with MergeHostBountyState: weekly season challenges are held to
// their fixed schedule and objective progress is clamped (src/bountyState.ts, "Host saves"). Kept here, like the escalation
// twin, because this route is its only caller; the dedicated path and its controller are untouched.
const HOST_BOUNTY_SAVE_ATTEMPTS = 8;
const HostBountySaveQueue = new PerAccountQueue();

function SaveHostBountyState(UserId: string, Body: unknown) {
	return HostBountySaveQueue.run(UserId, async () => {
		const Repository = GetRepositories().bountyStates;
		for (let Attempt = 0; Attempt < HOST_BOUNTY_SAVE_ATTEMPTS; Attempt++) {
			const Previous = await Repository.get(UserId);
			const { record, summary } = MergeHostBountyState(UserId, Previous, Body);
			const Saved = await Repository.saveIfVersion(record, Previous?.updateVersion);
			if (Saved !== undefined) {
				// [2026-10-14] The activity monitor counts the season challenges a host's save claimed, as it does a dedicated server's.
				RecordChallengeClaimsActivity(UserId, NewlyClaimedBountyIds(Saved).length);
				return { payload: BountyStatePayload(Saved), record: Saved, summary };
			}
		}
		throw new Error(`Host bounty state save remained contended for ${UserId}`);
	});
}

systemRouter.get("/bounty/:userId", HasParadoxBackendAuth, async (req: any, res) => {
	const UserId = String(req.params.userId);
	if (!IsAuthorizedBountyReader(req.AuthData, UserId)) {
		logger.warn(`Rejected cross-account bounty read actor=${req.AuthData?.userId ?? "unknown"} target=${UserId}`);
		res.status(403).send();
		return;
	}
	if (!BOUNTY_PERSISTENCE || UserId === BOUNTY_NO_PLAYER) {
		MonitorBountyLoad(UserId, MonitorSourceOf(req.AuthData), BOUNTY_PERSISTENCE ? "no-player sentinel" : "persistence off (stub)");
		res.status(200).json({ code: null, message: "OK", payload: BountyStatePayload(undefined) });
		return;
	}

	const { payload, record } = await GetBountyState(UserId);
	MonitorBountyLoad(UserId, MonitorSourceOf(req.AuthData), `stored ${JSON.stringify(BountyGroupCounts(record))} version=${record?.updateVersion ?? 0}`);
	res.status(200).json({ code: null, message: "OK", payload });
});

systemRouter.post("/bounty/:userId", HasParadoxBackendAuth, async (req: any, res) => {
	const UserId = String(req.params.userId);
	// [2026-10-13 realms S3] A player-host runtime (Paradox-account realm) saves bounties like a dedicated server - claims
	// included, by owner decision - through the same SaveBountyState flow, once the hostWrites hooks allow it; the save is
	// then tagged. Dedicated servers and everyone else are judged as before.
	const IsHostWrite = !IsAuthorizedBountyWriter(req.AuthData) && IsHostBountyWriter(req.AuthData);
	if (!IsAuthorizedBountyWriter(req.AuthData) && !IsHostWrite) {
		logger.warn(`Rejected bounty write without gameserver authority actor=${req.AuthData?.userId ?? "unknown"} target=${UserId}`);
		res.status(403).send();
		return;
	}
	if (!BOUNTY_PERSISTENCE || UserId === BOUNTY_NO_PLAYER) {
		MonitorBountySave(UserId, MonitorSourceOf(req.AuthData), req.body, BOUNTY_PERSISTENCE ? "no-player sentinel, not stored" : "persistence off (stub), not stored");
		res.status(200).json({ code: null, message: "OK", payload: BountyStatePayload(undefined) });
		return;
	}
	if (IsHostWrite) {
		const Denied = await GetP2PExtension().hostWrites.authorize(req, "BOUNTY", UserId);
		if (Denied !== undefined) {
			logger.warn(`Rejected host bounty write actor=${req.AuthData?.userId ?? "unknown"} target=${UserId}`);
			res.status(Denied.status).json(Denied.body);
			return;
		}
	}

	try {
		// [2026-10-13 realms S3 limits] A host's save is limited to what the real data shows is possible (SaveHostBountyState).
		const { payload, record, summary } = await (IsHostWrite ? SaveHostBountyState(UserId, req.body) : SaveBountyState(UserId, req.body));
		MonitorBountySave(UserId, MonitorSourceOf(req.AuthData), req.body,
			`stored ${summary.mode}${summary.group ? `:${summary.group}` : ""} incoming=${summary.incoming} removed=${summary.removed}`
			+ ` -> ${JSON.stringify(BountyGroupCounts(record))} version=${record.updateVersion}`
			+ (summary.host ? ` host: keptClaimedWeekly=${summary.host.keptClaimedWeekly} ignoredWeekly=${summary.host.ignoredWeekly} clampedProgress=${summary.host.clampedProgress}` : "")
			// [2026-10-22] why the sampled ignored entries were refused, with their stamps (bountyState.ts PlanHostBountySave)
			+ (summary.host?.ignoredWeeklyNotes?.length ? ` ignored=[${summary.host.ignoredWeeklyNotes.join("; ")}]` : ""));
		if (IsHostWrite) await GetP2PExtension().hostWrites.record(req, { kind: "BOUNTY", targetUserId: UserId, summary: HostBountyWriteSummary(summary, record) });
		// The same envelope as the GET (the full merged state), as the live service answered a save.
		res.status(200).json({ code: null, message: "OK", payload });
	}
	catch (Err) {
		if (Err instanceof BountySaveValidationError) {
			MonitorBountySave(UserId, MonitorSourceOf(req.AuthData), req.body, `REJECTED ${Err.message}`);
			res.status(400).json({ code: null, message: "Bad Request", payload: {} });
			return;
		}
		throw Err;
	}
});

// [2026-10-15] POST /bounty/delete/:userId (progression-prod): the 1.14.7 DeleteBountiesEndpoint, body { bounty_ids: [...] }.
// [2026-10-17] It is how the game CLAIMS a drafted bounty (UBountyComponent::ServerClaimBounty_Implementation with
// delete_claimed_bounties set, the base config's default; OnClaimBountyComplete pays the rewards on any 2xx answer), and how its
// reset removes bounties while it initialises them. Until now it changed nothing, so a claimed bounty stayed stored complete and
// unclaimed and was paid again on every later load. The named instances are now marked deleted (src/bountyState.ts, "Deletes"):
// never served again and never revived by a later save; the claim records on them are kept, so a season challenge still cannot
// be paid twice (controllers/challengeRewards.ts). The answer stays the usual envelope with a 200, whatever was changed. The auth
// and target checks are the bounty save's (a gameserver, or a host whose hostWrites hook allows BOUNTY for this player).
systemRouter.post("/bounty/delete/:userId", HasParadoxBackendAuth, async (req: any, res) => {
	const UserId = String(req.params.userId);
	const IsHostWrite = !IsAuthorizedBountyWriter(req.AuthData) && IsHostBountyWriter(req.AuthData);
	if (!IsAuthorizedBountyWriter(req.AuthData) && !IsHostWrite) {
		logger.warn("Rejected bounty delete without gameserver authority");
		res.status(403).send();
		return;
	}
	if (IsHostWrite) {
		const Denied = await GetP2PExtension().hostWrites.authorize(req, "BOUNTY", UserId);
		if (Denied !== undefined) {
			res.status(Denied.status).json(Denied.body);
			return;
		}
	}
	const Source = MonitorSourceOf(req.AuthData);
	MonitorBountyDeleteRaw(UserId, Source, req.headers?.["content-type"], req.body);
	const { ids: Ids, recognized: Recognized } = BountyDeleteIds(req.body);
	if (!BOUNTY_PERSISTENCE || UserId === BOUNTY_NO_PLAYER || Ids.length === 0) {
		const Why = !BOUNTY_PERSISTENCE ? "persistence off" : UserId === BOUNTY_NO_PLAYER ? "no-player sentinel" : Recognized ? "no bounty ids" : "no bounty_ids list";
		logger.info(`Bounty delete request acknowledged, nothing changed (${Why}, source=${Source})`);
		res.status(200).json({ code: null, message: "OK", payload: {} });
		return;
	}

	const Result = await DeleteBountyInstances(UserId, Ids);
	logger.info(`Bounty delete (source=${Source}): deleted=${JSON.stringify(Result.deleted)} already=${JSON.stringify(Result.alreadyDeleted)}`
		+ ` unknown=${JSON.stringify(Result.unknown)}${Result.record ? ` -> ${JSON.stringify(BountyGroupCounts(Result.record))} version=${Result.record.updateVersion}` : ""}`);
	if (IsHostWrite && Result.deleted.length > 0) {
		await GetP2PExtension().hostWrites.record(req, { kind: "BOUNTY", targetUserId: UserId, summary: HostBountyDeleteSummary(Result) });
	}
	res.status(200).json({ code: null, message: "OK", payload: {} });
});

systemRouter.get("/all/", HasParadoxBackendAuth, (req: any, res) => {
	logger.info("Mailbox (stubbed)");

	res.json({
		code: null,
		message: "OK",
		payload: {
			messages: []
		}
	});
});


// [1.12.0] mailbox-prod.steelyard.ca/patchnotes/{lang}/{version} - client warns (parse NotFound) without this.
// The login screen shows title + description in its preview box and `notes` behind "Read More" (same shape as
// the live 1.14.7 capture, DauntlessEndpointDocumentation/Mailbox/Patchnotes.md). The client's "Update
// <release_version>" line is collapsed by the runtime (LoginBranding in dllmain.cpp), so no version is served.
systemRouter.get("/patchnotes/:language/:gameversion", (req, res) => {
	logger.info(`Patch notes ${req.params.language}/${req.params.gameversion}`);

	res.status(200).json({
		code: null,
		message: "OK",
		payload: {
			date: "2026-10-08T00:00:00.000+00:00",
			description: "Welcome, Slayer! The Shattered Isles are calling again. Gather your party in Ramsgate and return to the hunt.",
			language: req.params.language ?? "en",
			notes: [
				{
					sections: [
						{
							description: "Mystic Paradox is a community project that keeps Dauntless alive. Your Slayer, gear and loadouts are kept on Mystic Paradox servers, so you can pick up right where you left off.",
							title: "The hunt continues",
							type: "featured"
						},
						{
							changes: [
								{
									list: [
										"Press **PLAY!** to travel to **Ramsgate**, the heart of the Shattered Isles",
										"Visit the **Training Grounds** to try out weapons and omnicells before you head out",
										"Pick a hunt, form a party and bring down your first **Behemoth**"
									]
								}
							],
							title: "Getting started",
							type: "default"
						}
					],
					title: "Welcome to Mystic Paradox",
					type: "new_to_dauntless"
				},
				{
					sections: [
						{
							changes: [
								{
									list: [
										"Mystic Paradox is still growing, so you may run into the odd bug",
										"If something goes wrong, tell the Mystic Paradox team what you were doing and roughly when it happened",
										"Thank you for hunting with us!"
									]
								}
							],
							title: "Help and feedback",
							type: "default"
						}
					],
					title: "Community",
					type: "quality_of_life"
				}
			],
			permalink: "/patch-notes/mysticparadox/",
			release_version: "",
			title: "Mystic Paradox"
		}
	});
});
