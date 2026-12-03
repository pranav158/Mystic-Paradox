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

import assert from "node:assert/strict";
import { test } from "node:test";

import { escapeXml, PingReply, redacted, sanitizeName } from "./xml";

test("escapeXml escapes all five XML metacharacters", () => {
    assert.equal(escapeXml(`<a href="x" id='y'>&</a>`), "&lt;a href=&quot;x&quot; id=&apos;y&apos;&gt;&amp;&lt;/a&gt;");
    assert.equal(escapeXml("plain text"), "plain text");
});

test("escapeXml is idempotent-safe for already-safe text", () => {
    assert.equal(escapeXml(""), "");
    assert.equal(escapeXml("no-specials-123"), "no-specials-123");
});

test("redacted reveals only length, never content", () => {
    assert.equal(redacted("secret-token"), "<redacted:12>");
    assert.equal(redacted(""), "<redacted:0>");
    assert.equal(redacted(undefined), "<redacted:0>");
    assert.equal(redacted(null), "<redacted:0>");
});

test("sanitizeName strips control chars and caps length", () => {
    assert.equal(sanitizeName("clean_name"), "clean_name");
    // control characters become '?'
    assert.equal(sanitizeName("bad\u0000name\u0007"), "bad?name?");
    // length cap adds an ellipsis
    const long = "x".repeat(200);
    const out = sanitizeName(long, 16);
    assert.ok(out.length <= 16 + 3);
    assert.ok(out.endsWith("..."));
});

// [2026-10-22] The game takes a keepalive reply only with the ping element; an empty result counted as a missed ping (reconnects every ~151 s).
test("the ping reply names the server and the client and carries the urn:xmpp:ping element", () => {
    assert.equal(PingReply("p-1", "prod.ol.epicgames.com", "acc@prod.ol.epicgames.com/V2:Jackal:WIN::AB"),
        '<iq type="result" id="p-1" from="prod.ol.epicgames.com" to="acc@prod.ol.epicgames.com/V2:Jackal:WIN::AB"><ping xmlns="urn:xmpp:ping"/></iq>');
    assert.equal(PingReply('a"b', "d"), '<iq type="result" id="a&quot;b" from="d"><ping xmlns="urn:xmpp:ping"/></iq>');
});
