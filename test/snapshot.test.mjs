// Unit tests for waiting for an event's thumbnail (no network, no real waiting).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const S = require("../build/lib/snapshot.js");

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 0xff, 0xd9]);
const OLD = Buffer.from(JPEG);
const run = (o) => {
    const clock = { now: 0 };
    return S.waitForEventImage({
        isOld: (i) => i === OLD,
        stored: () => Promise.reject(new Error("No stored snapshot is available")),
        delay: (ms) => ((clock.now += ms), Promise.resolve()),
        superseded: () => false,
        debug() {},
        ...o(clock),
    }).then((r) => ({ ...r, at: clock.now }));
};

test("a thumbnail the SDK gets on a later attempt is used", async () => {
    const r = await run((c) => ({ stored: () => (c.now < 6500 ? Promise.reject(new Error("pending")) : Promise.resolve(JPEG)) }));
    assert.equal(r.image, JPEG);
    assert.equal(r.at, 7000);
});

test("the picture of an earlier event is not taken for the new one", async () => {
    const r = await run(() => ({ stored: () => Promise.resolve(OLD) }));
    assert.equal(r.image, undefined);
    assert.equal(r.failure, "no thumbnail arrived");
});

test("after the SDK gave up, the adapter downloads the thumbnail itself", async () => {
    let calls = 0;
    const r = await run(() => ({ download: () => (++calls < 2 ? Promise.reject(new Error("404")) : Promise.resolve(JPEG)) }));
    assert.deepEqual(r.image, JPEG);
    assert.equal(r.at, 30_000);
});

test("once the SDK has given the thumbnail up, the adapter fetches it at once", async () => {
    const gone = Object.assign(new Error("No stored snapshot is available"), { reason: "invalid-image" });
    const r = await run(() => ({ stored: () => Promise.reject(gone), download: () => Promise.resolve(JPEG) }));
    assert.deepEqual(r, { image: JPEG, at: 3000 });
    // and tries again later
    let calls = 0;
    const late = await run(() => ({
        stored: () => Promise.reject(gone),
        download: () => (++calls < 2 ? Promise.reject(new Error("404")) : Promise.resolve(JPEG)),
    }));
    assert.equal(late.at, 15_000);
});

test("a thumbnail that never comes ends with the reason", async () => {
    const r = await run(() => ({ download: () => Promise.reject(new Error("404")) }));
    assert.equal(r.failure, "404");
    assert.equal(r.at, 60_000);
});

test("a failed download names the HTTP status", async () => {
    const e = Object.assign(new Error("Media download failed"), { mediaFailure: "http-status", status: 404 });
    assert.equal((await run(() => ({ download: () => Promise.reject(e) }))).failure, "Media download failed (HTTP 404)");
});

test("the same unreadable data twice ends the attempts early", async () => {
    let calls = 0;
    const r = await run(() => ({ download: () => (calls++, Promise.resolve(Buffer.from("encrypted"))) }));
    assert.equal(calls, 2);
    assert.equal(r.at, 30_000);
    assert.match(r.failure, /^not a complete JPEG \(9 bytes/);
});

test("a superseded event stops waiting without a picture or a failure", async () => {
    const r = await run((c) => ({ superseded: () => c.now > 3000, download: () => assert.fail("must not download") }));
    assert.deepEqual(r, { at: 7000 });
});

test("completeJpeg cuts a short trailer and refuses anything else", () => {
    assert.deepEqual(S.completeJpeg(Buffer.concat([JPEG, Buffer.from([0, 0, 0])])), JPEG);
    assert.equal(S.completeJpeg(JPEG.subarray(0, 6)), undefined);
    assert.equal(S.completeJpeg(Buffer.concat([JPEG, Buffer.alloc(5000)])), undefined);
    assert.equal(S.completeJpeg(Buffer.from("v8_eufysecurity:xyz")), undefined);
});
