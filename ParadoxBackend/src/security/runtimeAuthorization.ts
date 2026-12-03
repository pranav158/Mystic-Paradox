/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { LauncherApiError } from "./launcherErrors";
import { IsTestServer } from "../config/serverInstance";

export const RUNTIME_CHANNELS = ["stable", "beta", "dev"] as const;
export type RuntimeChannel = typeof RUNTIME_CHANNELS[number];

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;
const RUNTIME_TARGET = "client";
const RUNTIME_PLATFORM = "windows-x86_64";

interface RuntimeManifestRecord {
    version?: unknown;
    targetChangelist?: unknown;
    sha256?: unknown;
    extraFiles?: unknown;
}

export interface RuntimeArtifactHash {
    name: string;
    sha256: string;
}

export interface ApprovedRuntimeAttestation {
    version: string;
    runtimeSha256: string;
    artifactSetSha256: string;
    artifacts: RuntimeArtifactHash[];
}

/** Every launcher installs and reports these: the runtime and the winmm proxy that loads it. */
const CORE_INSTALLED_ARTIFACTS = ["MysticParadox.dll", "winmm.dll"];

/**
 * The published manifest's other files (an optional module's runtime files, such as the co-op transport) are
 * reported all or none: a launcher that uses them reports every one, a launcher that does not reports the core
 * files alone. The game client never loads them. Their names are feed data, not code.
 */
function OptionalInstalledArtifacts(approved: ApprovedRuntimeAttestation): string[] {
    const core = new Set(CORE_INSTALLED_ARTIFACTS.map((name) => name.toLowerCase()));
    return approved.artifacts.map((entry) => entry.name).filter((name) => !core.has(name.toLowerCase()));
}

const SAFE_ARTIFACT_NAME = /^[A-Za-z0-9._-]{1,96}$/;
const SAFE_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

export function ParseRuntimeChannel(value: unknown): RuntimeChannel {
    if (typeof value === "string" && (RUNTIME_CHANNELS as readonly string[]).includes(value)) {
        return value as RuntimeChannel;
    }
    throw new LauncherApiError("AUTH_VALIDATION_FAILED", "runtimeChannel must be stable, beta, or dev.");
}

export function NormalizeRuntimeSha256(value: unknown): string {
    const Normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (!SHA256_HEX_PATTERN.test(Normalized)) {
        throw new LauncherApiError("AUTH_VALIDATION_FAILED", "runtimeSha256 must be a SHA-256 hash.");
    }
    return Normalized;
}

function NormalizePublishedRuntimeSha256(value: unknown): string {
    try {
        return NormalizeRuntimeSha256(value);
    } catch {
        throw new LauncherApiError(
            "RUNTIME_BUILD_UNSUPPORTED",
            "The published runtime manifest has an invalid SHA-256 hash."
        );
    }
}

function HasAll(seen: Set<string>, names: readonly string[]): boolean {
    return names.every((name) => seen.has(name.toLowerCase()));
}

/**
 * A launcher reports either the core set or the core plus all of the optional files. A name the published
 * manifest does not list makes the set malformed.
 */
function NormalizeRuntimeArtifactSet(value: unknown, optionalArtifacts: readonly string[]): RuntimeArtifactHash[] {
    const knownArtifacts = new Set([...CORE_INSTALLED_ARTIFACTS, ...optionalArtifacts].map((name) => name.toLowerCase()));
    if (!Array.isArray(value) || value.length > knownArtifacts.size) {
        throw new LauncherApiError("AUTH_VALIDATION_FAILED", "The complete runtime artifact set is required.");
    }
    const seen = new Set<string>();
    const normalized = value.map((raw) => {
        const input = raw as Partial<RuntimeArtifactHash>;
        const name = typeof input?.name === "string" ? input.name : "";
        if (!SAFE_ARTIFACT_NAME.test(name) || seen.has(name.toLowerCase()) ||
            !knownArtifacts.has(name.toLowerCase())) {
            throw new LauncherApiError("AUTH_VALIDATION_FAILED", "The runtime artifact set is malformed.");
        }
        seen.add(name.toLowerCase());
        return { name, sha256: NormalizeRuntimeSha256(input.sha256) };
    });
    const reportsOptional = optionalArtifacts.some((name) => seen.has(name.toLowerCase()));
    if (!HasAll(seen, CORE_INSTALLED_ARTIFACTS) || (reportsOptional && !HasAll(seen, optionalArtifacts))) {
        throw new LauncherApiError("AUTH_VALIDATION_FAILED", "The complete runtime artifact set is required.");
    }
    return normalized.sort((left, right) => left.name.localeCompare(right.name));
}

function ArtifactSetDigest(artifacts: RuntimeArtifactHash[]): string {
    return crypto.createHash("sha256")
        .update(artifacts.map((entry) => `${entry.name.toLowerCase()}:${entry.sha256}`).join("\n"))
        .digest("hex");
}

/** [2026-10-17] Operator-named test accounts: comma-separated ids, at most this many are read. */
export const TEST_CHANNEL_ACCOUNTS_ENV = "MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS";
export const TEST_CHANNEL_ENV = "MYSTICPARADOX_TEST_CHANNEL";
const TEST_CHANNEL_MAX_ACCOUNTS = 20;
const TEST_CHANNEL_ACCOUNT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * [2026-10-17] The test channel: the accounts listed in MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS play on MYSTICPARADOX_TEST_CHANNEL
 * (beta or dev; dev when unset or anything else) instead of stable. Their launcher policy names that channel, so their launcher
 * installs its runtime and reads its Guard manifest; the game ticket requires it; its feed opens to them; and their presence as a
 * realm host is checked against it. An operator can so try a new runtime, transport or launcher on the live server with their own
 * accounts before it is published to stable for everyone. Empty or unset: every account plays stable.
 */
export function TestChannelAccounts(environment: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
    const ids = (environment[TEST_CHANNEL_ACCOUNTS_ENV] ?? "").split(",").map((value) => value.trim())
        .filter((value) => TEST_CHANNEL_ACCOUNT_ID.test(value));
    // [2026-10-21] Plus the accounts the dashboard put on the test channel (services/testChannelGrants.ts), e.g. staff.
    return new Set([...ids.slice(0, TEST_CHANNEL_MAX_ACCOUNTS), ...GrantedTestChannel]);
}

/** Only the accounts listed in MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS (the dashboard cannot take them off). */
export function EnvironmentTestChannelAccounts(environment: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
    return new Set((environment[TEST_CHANNEL_ACCOUNTS_ENV] ?? "").split(",").map((value) => value.trim())
        .filter((value) => TEST_CHANNEL_ACCOUNT_ID.test(value)).slice(0, TEST_CHANNEL_MAX_ACCOUNTS));
}

const GRANTED_TEST_CHANNEL_MAX = 200;
let GrantedTestChannel: ReadonlySet<string> = new Set();

/** [2026-10-21] Replaces the dashboard's test channel accounts (read synchronously by every channel check). */
export function SetGrantedTestChannelAccounts(userIds: Iterable<string>): void {
    GrantedTestChannel = new Set([...userIds].filter((id) => TEST_CHANNEL_ACCOUNT_ID.test(id)).slice(0, GRANTED_TEST_CHANNEL_MAX));
}

/** The test channel's name: beta or dev (the default). Never stable, so a listed account is always moved off it. */
export function TestRuntimeChannel(environment: NodeJS.ProcessEnv = process.env): RuntimeChannel {
    return (environment[TEST_CHANNEL_ENV] ?? "").trim() === "beta" ? "beta" : "dev";
}

/**
 * [2026-10-17] The launcher's channel switch: a listed account may choose stable instead of the test channel. The choices are kept
 * here (synchronous readers: the policy, the game ticket, the feeds, realm hosting), loaded at start for the listed accounts and
 * updated on every switch (services/runtimeChannelChoice.ts). Only a listed account's choice is ever read.
 */
const ChannelChoices = new Map<string, "stable" | "test">();

export function RememberRuntimeChannelChoice(userId: string, choice: "stable" | "test" | undefined): void {
    if (choice === undefined) ChannelChoices.delete(userId);
    else ChannelChoices.set(userId, choice);
}

/**
 * Whether the launcher may offer this account the channel switch: it is listed in MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS.
 * [2026-10-19] Never on the test server (config/serverInstance.ts): every account plays the test channel there.
 */
export function RuntimeChannelSwitchable(userId: string | undefined, environment: NodeJS.ProcessEnv = process.env): boolean {
    if (IsTestServer(environment)) return false;
    return userId !== undefined && TestChannelAccounts(environment).has(userId);
}

/**
 * The runtime channel of one account: for a listed account the test channel unless it chose stable; stable for everyone else.
 * [2026-10-19] The test server puts every account on the test channel.
 */
export function RuntimeChannelForAccount(userId: string | undefined, environment: NodeJS.ProcessEnv = process.env): RuntimeChannel {
    if (IsTestServer(environment)) return TestRuntimeChannel(environment);
    if (!RuntimeChannelSwitchable(userId, environment)) return "stable";
    return ChannelChoices.get(userId!) === "stable" ? "stable" : TestRuntimeChannel(environment);
}

/**
 * The channel returned by the current launcher policy for this account.
 * [2026-10-16, owner] Stable for every account: the tester role no longer moves a launcher to another channel (security/testerFeatures.ts).
 * [2026-10-17] Except the operator's test accounts (RuntimeChannelForAccount).
 */
export function ExpectedRuntimeChannel(_roles: readonly string[], userId?: string,
    environment: NodeJS.ProcessEnv = process.env): RuntimeChannel {
    return RuntimeChannelForAccount(userId, environment);
}

/**
 * Enforces the server-derived policy channel rather than trusting the channel declared by a
 * launcher. This deliberately rejects an account claiming stable while actually retaining a
 * cached beta DLL once the runtime hash check below is also applied.
 */
export function AssertRuntimeChannelMatchesAccount(requested: RuntimeChannel, roles: readonly string[], userId?: string,
    environment: NodeJS.ProcessEnv = process.env): void {
    const Expected = ExpectedRuntimeChannel(roles, userId, environment);
    if (requested === Expected) return;

    throw new LauncherApiError(
        "AUTH_CHANNEL_MISMATCH",
        `Your account currently requires the ${Expected} runtime channel.`
    );
}

export function RuntimeUpdateRoot(): string {
    return path.resolve(process.env.LAUNCHER_UPDATE_ROOT ?? path.join(process.cwd(), "updates"));
}

export function RuntimeManifestPath(channel: RuntimeChannel, updateRoot = RuntimeUpdateRoot()): string {
    return path.join(updateRoot, "runtime", RUNTIME_TARGET, channel, RUNTIME_PLATFORM, "latest.json");
}

export function GetApprovedRuntimeSha256(channel: RuntimeChannel, updateRoot = RuntimeUpdateRoot()): string {
    let Manifest: RuntimeManifestRecord;
    try {
        Manifest = JSON.parse(fs.readFileSync(RuntimeManifestPath(channel, updateRoot), "utf8")) as RuntimeManifestRecord;
    } catch {
        throw new LauncherApiError("RUNTIME_BUILD_UNSUPPORTED", `No approved ${channel} runtime is currently published.`);
    }

    const TargetChangelist = Number(process.env.TARGET_CHANGELIST ?? NaN);
    if (!Number.isFinite(TargetChangelist) || Number(Manifest.targetChangelist) !== TargetChangelist) {
        throw new LauncherApiError("RUNTIME_BUILD_UNSUPPORTED", "The published runtime does not match the supported game build.");
    }

    const Hash = typeof Manifest.sha256 === "string" ? Manifest.sha256.trim().toLowerCase() : "";
    if (!SHA256_HEX_PATTERN.test(Hash)) {
        throw new LauncherApiError("RUNTIME_BUILD_UNSUPPORTED", "The published runtime manifest has an invalid SHA-256 hash.");
    }
    return Hash;
}

export function GetApprovedRuntimeAttestation(channel: RuntimeChannel,
    updateRoot = RuntimeUpdateRoot()): ApprovedRuntimeAttestation {
    let manifest: RuntimeManifestRecord;
    try {
        manifest = JSON.parse(fs.readFileSync(RuntimeManifestPath(channel, updateRoot), "utf8")) as RuntimeManifestRecord;
    } catch {
        throw new LauncherApiError("RUNTIME_BUILD_UNSUPPORTED", `No approved ${channel} runtime is currently published.`);
    }
    const targetChangelist = Number(process.env.TARGET_CHANGELIST ?? NaN);
    const version = typeof manifest.version === "string" ? manifest.version.trim() : "";
    if (!Number.isFinite(targetChangelist) || Number(manifest.targetChangelist) !== targetChangelist ||
        !SAFE_VERSION.test(version)) {
        throw new LauncherApiError("RUNTIME_BUILD_UNSUPPORTED", "The published runtime manifest is invalid or targets another game build.");
    }
    const mainHash = NormalizePublishedRuntimeSha256(manifest.sha256);
    if (!Array.isArray(manifest.extraFiles)) {
        throw new LauncherApiError("RUNTIME_BUILD_UNSUPPORTED", "The published runtime manifest is incomplete.");
    }
    const artifacts: RuntimeArtifactHash[] = [{ name: "MysticParadox.dll", sha256: mainHash }];
    const seen = new Set(["mysticparadox.dll"]);
    for (const raw of manifest.extraFiles) {
        const extra = raw as { name?: unknown; sha256?: unknown };
        const name = typeof extra?.name === "string" ? extra.name : "";
        if (!SAFE_ARTIFACT_NAME.test(name) || seen.has(name.toLowerCase())) {
            throw new LauncherApiError("RUNTIME_BUILD_UNSUPPORTED", "The published runtime manifest has a duplicate or unsafe artifact.");
        }
        seen.add(name.toLowerCase());
        artifacts.push({ name, sha256: NormalizePublishedRuntimeSha256(extra.sha256) });
    }
    const normalized = artifacts.sort((left, right) => left.name.localeCompare(right.name));
    if (!HasAll(seen, CORE_INSTALLED_ARTIFACTS)) {
        throw new LauncherApiError("RUNTIME_BUILD_UNSUPPORTED", "The published runtime manifest does not contain the complete required artifact set.");
    }
    return { version, runtimeSha256: mainHash, artifactSetSha256: ArtifactSetDigest(normalized), artifacts: normalized };
}

/**
 * Every reported file must match the signed manifest's hash for that name. A launcher reports the
 * core set, or the core plus all of the manifest's optional files, so those are not required of a core
 * client. The returned digest covers the set actually verified.
 */
export function AssertRuntimeArtifactSetApproved(channel: RuntimeChannel, requestedVersion: unknown,
    requestedArtifacts: unknown, updateRoot = RuntimeUpdateRoot()): ApprovedRuntimeAttestation {
    const version = typeof requestedVersion === "string" ? requestedVersion.trim() : "";
    if (!SAFE_VERSION.test(version)) {
        throw new LauncherApiError("AUTH_VALIDATION_FAILED", "runtimeManifestVersion is invalid.");
    }
    const approved = GetApprovedRuntimeAttestation(channel, updateRoot);
    const actual = NormalizeRuntimeArtifactSet(requestedArtifacts, OptionalInstalledArtifacts(approved));
    const approvedByName = new Map(approved.artifacts.map((entry) => [entry.name.toLowerCase(), entry.sha256]));
    if (version !== approved.version ||
        actual.some((entry) => approvedByName.get(entry.name.toLowerCase()) !== entry.sha256)) {
        throw new LauncherApiError("RUNTIME_BUILD_UNSUPPORTED", `The installed ${channel} runtime set is not the approved release.`);
    }
    return { ...approved, artifactSetSha256: ArtifactSetDigest(actual), artifacts: actual };
}

export function AssertRuntimeHashApproved(
    channel: RuntimeChannel,
    runtimeSha256: unknown,
    updateRoot = RuntimeUpdateRoot()
): string {
    const Actual = NormalizeRuntimeSha256(runtimeSha256);
    const Approved = GetApprovedRuntimeSha256(channel, updateRoot);
    if (Actual !== Approved) {
        throw new LauncherApiError("RUNTIME_BUILD_UNSUPPORTED", `The installed ${channel} runtime is not the approved release.`);
    }
    return Actual;
}
