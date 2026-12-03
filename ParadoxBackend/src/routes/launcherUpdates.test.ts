import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import {
    AllowedRuntimeExtraFiles,
    DecideLauncherUpdate,
    LauncherDownloadTarget,
    LauncherInstallerPath,
    LauncherUpdateUrlPrefixes,
    ParseByteRange,
    SendFeedFile,
    UpdaterManifest,
    validateGuardManifestWindow,
    WithPublicRuntimeUrls,
} from "./launcherUpdates";

const NOW = Date.parse("2026-09-09T00:00:00.000Z");

test("Guard manifest window accepts a current, future-expiring manifest", () => {
    assert.doesNotThrow(() => validateGuardManifestWindow(
        "2026-09-08T23:59:00.000Z",
        "2026-09-09T01:00:00.000Z",
        NOW,
    ));
});

test("Guard manifest window rejects an issue time beyond the clock-skew bound", () => {
    assert.throws(() => validateGuardManifestWindow(
        "2026-09-09T00:05:01.000Z",
        "2026-09-09T01:00:00.000Z",
        NOW,
    ), /too far in the future/);
});

test("Guard manifest window rejects expired manifests", () => {
    assert.throws(() => validateGuardManifestWindow(
        "2026-09-08T23:00:00.000Z",
        "2026-09-08T23:59:59.000Z",
        NOW,
    ), /expired/);
});

test("Guard manifest window rejects reversed timestamps", () => {
    assert.throws(() => validateGuardManifestWindow(
        "2026-09-09T00:30:00.000Z",
        "2026-09-09T00:20:00.000Z",
        NOW,
    ), /not after/);
});

test("Guard manifest window rejects a lifetime beyond the publisher bound", () => {
    assert.throws(() => validateGuardManifestWindow(
        "2026-01-01T00:00:00.000Z",
        "2027-01-01T00:00:00.001Z",
        NOW,
    ), /maximum allowed window/);
});

test("Guard manifest window rejects malformed timestamps", () => {
    assert.throws(() => validateGuardManifestWindow("not-a-time", "2026-09-09T01:00:00.000Z", NOW), /invalid/);
});

test("runtime extra files are the winmm proxy plus the configured safe names", () => {
    const previous = process.env.RUNTIME_EXTRA_FILES;
    try {
        delete process.env.RUNTIME_EXTRA_FILES;
        assert.deepEqual([...AllowedRuntimeExtraFiles()], ["winmm.dll"]);
        process.env.RUNTIME_EXTRA_FILES = " Coop-Transport.dll, coop-admission.key ,../evil.dll,";
        assert.deepEqual([...AllowedRuntimeExtraFiles()], ["winmm.dll", "coop-transport.dll", "coop-admission.key"]);
    } finally {
        if (previous === undefined) delete process.env.RUNTIME_EXTRA_FILES;
        else process.env.RUNTIME_EXTRA_FILES = previous;
    }
});

// [2026-10-15] Launcher self-update manifests (RELEASING.md): GitHub-hosted installers and the old self-hosted layout.
const BASE = "https://paradox.example.net";
const RELEASES = "https://github.com/pranav158/Mystic-Paradox/releases/download/";
const PREFIXES = LauncherUpdateUrlPrefixes({}, BASE);
const githubManifest = (version = "0.1.64", over: Record<string, unknown> = {}): Record<string, unknown> => ({
    version,
    notes: "update",
    pub_date: "2026-10-15T10:00:00.000Z",
    url: `${RELEASES}launcher-v${version}/Mystic.Paradox.Launcher_${version}_x64-setup.exe`,
    signature: "c2lnbmF0dXJl",
    sha256: "0".repeat(64),
    size: 5_000_000,
    ...over,
});

test("launcher update prefixes: this backend's update route, then the public repo's releases unless configured", () => {
    assert.deepEqual(PREFIXES, [`${BASE}/launcher/v1/updates/`, RELEASES]);
    assert.deepEqual(
        LauncherUpdateUrlPrefixes({ LAUNCHER_UPDATE_URL_PREFIXES: " https://github.com/a/b/releases/download/ ,http://insecure/,https://no-slash,https://q/?x=1/" }, BASE),
        [`${BASE}/launcher/v1/updates/`, "https://github.com/a/b/releases/download/"],
    );
});

test("a GitHub-hosted manifest is offered to older launchers only", () => {
    assert.deepEqual(DecideLauncherUpdate(githubManifest(), "0.1.63", PREFIXES), { offer: true });
    assert.deepEqual(DecideLauncherUpdate(githubManifest(), "0.1.64", PREFIXES), { offer: false, reason: "up to date" });
    assert.deepEqual(DecideLauncherUpdate(githubManifest(), "0.2.0", PREFIXES), { offer: false, reason: "up to date" });
    assert.deepEqual(DecideLauncherUpdate(githubManifest("0.1.10"), "0.1.9", PREFIXES), { offer: true });
    assert.deepEqual(DecideLauncherUpdate(undefined, "0.1.63", PREFIXES), { offer: false, reason: "no launcher manifest" });
});

test("a manifest pointing elsewhere, over http, with a query, unsigned or without a version is not offered", () => {
    for (const manifest of [
        githubManifest("0.1.64", { url: "https://evil.example/x_0.1.64_x64-setup.exe" }),
        githubManifest("0.1.64", { url: `${RELEASES.replace("https:", "http:")}v/x.exe` }),
        githubManifest("0.1.64", { url: `${RELEASES}v/x.exe?redirect=1` }),
        githubManifest("0.1.64", { url: RELEASES }),
        githubManifest("0.1.64", { signature: "" }),
        githubManifest("0.1.64-beta"),
    ]) {
        assert.equal(DecideLauncherUpdate(manifest, "0.1.63", PREFIXES).offer, false, JSON.stringify(manifest.url ?? manifest.version));
    }
});

test("the old self-hosted layout (file + this backend's download route) still works", () => {
    const selfHosted = githubManifest("0.1.42", { file: "Mystic Paradox Launcher_0.1.42_x64-setup.exe", url: `${BASE}/launcher/v1/updates/windows/x86_64/download` });
    assert.deepEqual(DecideLauncherUpdate(selfHosted, "0.1.41", PREFIXES), { offer: true });
    assert.deepEqual(LauncherDownloadTarget(selfHosted, PREFIXES), { kind: "file", version: "0.1.42", file: "Mystic Paradox Launcher_0.1.42_x64-setup.exe" });
    assert.equal(LauncherDownloadTarget({ ...selfHosted, file: "../escape.exe" }, PREFIXES), undefined);
});

test("the download route redirects to an allowed release download, never to itself or elsewhere", () => {
    const manifest = githubManifest();
    assert.deepEqual(LauncherDownloadTarget(manifest, PREFIXES), { kind: "redirect", url: manifest.url });
    assert.equal(LauncherDownloadTarget(githubManifest("0.1.64", { url: `${BASE}/launcher/v1/updates/windows/x86_64/download` }), PREFIXES), undefined);
    assert.equal(LauncherDownloadTarget(githubManifest("0.1.64", { url: "https://evil.example/x.exe" }), PREFIXES), undefined);
    assert.equal(LauncherDownloadTarget(undefined, PREFIXES), undefined);
});

// [2026-10-15] Self-hosted installers (GITHUB_RELEASES.md): the manager writes launcher/<target>/<arch>/<version>/<file>.
const ownName = (version: string): string => `MysticParadoxLauncher_${version}_x64-setup.exe`;
const ownManifest = (version = "0.1.64"): Record<string, unknown> => githubManifest(version, {
    url: `${BASE}/launcher/v1/updates/windows/x86_64/files/${version}/${ownName(version)}`,
    file: ownName(version),
});

test("a self-hosted manifest is offered only while its installer is on this server", () => {
    const seen: string[] = [];
    const onDisk = (present: boolean) => (version: string, file: string): boolean => {
        seen.push(`${version}/${file}`);
        return present;
    };
    assert.deepEqual(DecideLauncherUpdate(ownManifest(), "0.1.63", PREFIXES, onDisk(true)), { offer: true });
    assert.deepEqual(seen, [`0.1.64/${ownName("0.1.64")}`]);
    assert.deepEqual(DecideLauncherUpdate(ownManifest(), "0.1.63", PREFIXES, onDisk(false)), { offer: false, reason: "the manifest's installer is not on this server" });
    // An up-to-date launcher is answered before the disk is looked at; a GitHub manifest never asks.
    assert.deepEqual(DecideLauncherUpdate(ownManifest(), "0.1.64", PREFIXES, onDisk(false)), { offer: false, reason: "up to date" });
    assert.deepEqual(DecideLauncherUpdate(githubManifest(), "0.1.63", PREFIXES, onDisk(false)), { offer: true });
});

test("the updater gets only Tauri's fields", () => {
    assert.deepEqual(Object.keys(UpdaterManifest(ownManifest())).sort(), ["notes", "pub_date", "signature", "url", "version"]);
    assert.deepEqual(UpdaterManifest({ version: "0.1.64", url: "u", signature: "s" }), { version: "0.1.64", url: "u", signature: "s" });
});

test("the versioned installer route serves only this version's installer names, inside the update root", () => {
    const root = "/srv/updates";
    const ok = LauncherInstallerPath(root, "windows", "x86_64", "0.1.64", ownName("0.1.64"));
    assert.ok(ok !== undefined && ok.endsWith(ownName("0.1.64")) && ok.includes("0.1.64"));
    for (const [target, arch, version, file] of [
        ["windows", "x86_64", "0.1.64", "Mystic Paradox Launcher_0.1.64_x64-setup.exe"],
        ["windows", "x86_64", "0.1.64", ownName("0.1.63")],
        ["windows", "x86_64", "0.1", "MysticParadoxLauncher_0.1_x64-setup.exe"],
        ["windows", "x86_64", "0.1.64", "latest.json"],
        ["windows", "x86_64", "0.1.64", "..%2F" + ownName("0.1.64")],
        ["..", "x86_64", "0.1.64", ownName("0.1.64")],
        ["windows", "x86_64", "../0.1.64", ownName("0.1.64")],
    ]) {
        assert.equal(LauncherInstallerPath(root, target, arch, version, file), undefined, `${target}/${arch}/${version}/${file}`);
    }
});

// [2026-10-22] The test server's launchers download only from the test server: the served links follow this server's address.
test("a served runtime manifest names this server's own download links; the signed fields are untouched", () => {
    const stored = {
        version: "0.2.153", sha256: "ab", signature: "sig", file: "MysticParadox-0.2.153-client-647472.dll",
        url: "https://paradox.example.com/launcher/v1/runtime/client/dev/windows-x86_64/download",
        extraFiles: [{ name: "winmm.dll", size: 1, sha256: "cd", signature: "s2",
            url: "https://paradox.example.com/launcher/v1/runtime/client/dev/windows-x86_64/extra/winmm.dll" }],
    };
    const served = WithPublicRuntimeUrls(stored, "client", "dev", "windows-x86_64", "https://test.example.com");
    assert.equal(served.url, "https://test.example.com/launcher/v1/runtime/client/dev/windows-x86_64/download");
    assert.equal(served.extraFiles[0].url, "https://test.example.com/launcher/v1/runtime/client/dev/windows-x86_64/extra/winmm.dll");
    assert.equal(served.extraFiles[0].signature, "s2");
    assert.equal(served.signature, "sig");
    assert.equal(stored.url.startsWith("https://paradox.example.com/"), true, "the stored manifest is not changed");
    assert.deepEqual(WithPublicRuntimeUrls(stored, "client", "dev", "windows-x86_64", "https://paradox.example.com"), stored,
        "on the main server the links are the stored ones");
});

// [2026-11-01] A launcher resumes a stopped download with one byte range (launcher 0.1.100).
test("a byte range is one start-to-end or start-to-the-end range inside the file; anything else is the whole file", () => {
    assert.deepEqual(ParseByteRange("bytes=100-", 1000), { start: 100, end: 999 });
    assert.deepEqual(ParseByteRange("bytes=0-499", 1000), { start: 0, end: 499 });
    assert.deepEqual(ParseByteRange("bytes=900-5000", 1000), { start: 900, end: 999 }, "an end past the file stops at its last byte");
    assert.equal(ParseByteRange("bytes=1000-", 1000), "unsatisfiable");
    assert.equal(ParseByteRange("bytes=2000-", 1000), "unsatisfiable");
    for (const header of [undefined, "", "bytes=-500", "bytes=0-10,20-30", "items=0-10", "bytes=500-100", "bytes=abc-"]) {
        assert.equal(ParseByteRange(header, 1000), undefined, String(header));
    }
});

test("a feed file is served whole, or from the byte the launcher already has (206), and a start past the end is 416", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feed-range-"));
    const file = path.join(dir, "runtime-extra.bin");
    const bytes = Buffer.from(Array.from({ length: 4096 }, (_, index) => index % 251));
    fs.writeFileSync(file, bytes);
    const app = express();
    app.get("/file", (req, res) => SendFeedFile(req, res, file));
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const get = async (headers: Record<string, string>) => {
        const response = await fetch(`http://127.0.0.1:${port}/file`, { headers });
        return { status: response.status, headers: response.headers, body: Buffer.from(await response.arrayBuffer()) };
    };
    try {
        const whole = await get({});
        assert.equal(whole.status, 200);
        assert.equal(whole.headers.get("accept-ranges"), "bytes");
        assert.equal(whole.headers.get("content-length"), "4096");
        assert.ok(whole.body.equals(bytes));

        const rest = await get({ Range: "bytes=1000-" });
        assert.equal(rest.status, 206);
        assert.equal(rest.headers.get("content-range"), "bytes 1000-4095/4096");
        assert.equal(rest.headers.get("content-length"), "3096");
        assert.ok(rest.body.equals(bytes.subarray(1000)));

        const past = await get({ Range: "bytes=4096-" });
        assert.equal(past.status, 416);
        assert.equal(past.headers.get("content-range"), "bytes */4096");

        const several = await get({ Range: "bytes=0-1,5-6" });
        assert.equal(several.status, 200, "several ranges get the whole file");
        assert.equal(several.body.length, 4096);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
