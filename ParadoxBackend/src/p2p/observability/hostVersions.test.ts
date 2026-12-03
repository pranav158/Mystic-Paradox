/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// [2026-10-27] A host's runtime hash named by the feed's version
// folders, and the versions served now. The feed root is read when the update routes load, so it is set before they are imported.
const Root = fs.mkdtempSync(path.join(os.tmpdir(), "host-versions-"));
process.env.LAUNCHER_UPDATE_ROOT = Root;
const Write = (relative: string, value: unknown) => {
    fs.mkdirSync(path.dirname(path.join(Root, relative)), { recursive: true });
    fs.writeFileSync(path.join(Root, relative), JSON.stringify(value));
};
Write("runtime/client/stable/windows-x86_64/0.2.214/manifest.json", { version: "0.2.214", sha256: "AA11" });
Write("runtime/client/dev/windows-x86_64/0.2.214/manifest.json", { version: "0.2.214", sha256: "aa11" });
Write("runtime/client/stable/windows-x86_64/0.2.215/manifest.json", { version: "0.2.215", sha256: "bb22" });
Write("runtime/client/dev/windows-x86_64/0.2.217/manifest.json", { version: "0.2.217", sha256: "cc33" });
Write("runtime/client/stable/windows-x86_64/latest.json", { version: "0.2.215", sha256: "bb22" });
Write("runtime/client/dev/windows-x86_64/latest.json", { version: "0.2.217", sha256: "cc33" });
Write("launcher/windows/x86_64/latest.json", { version: "0.1.95" });

test("[2026-10-27] a runtime hash is named by the feed (stable first); the served versions per channel", async () => {
    const { CurrentVersions, RuntimeVersionOfSha256 } = await import("./hostVersions");
    assert.deepEqual(RuntimeVersionOfSha256("aa11"), { version: "0.2.214", channel: "stable" }, "on both channels: stable names it");
    assert.deepEqual(RuntimeVersionOfSha256("CC33"), { version: "0.2.217", channel: "dev" });
    assert.equal(RuntimeVersionOfSha256("ffff"), undefined);
    assert.equal(RuntimeVersionOfSha256(undefined), undefined);
    assert.deepEqual(CurrentVersions(), { launcher: "0.1.95", runtime: { stable: "0.2.215", dev: "0.2.217" } });
});
