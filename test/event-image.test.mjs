// Unit tests for event pictures the SDK does not deliver itself (no network).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import * as sdk from "@mega-yfue/eufy-sdk";

const require = createRequire(import.meta.url);
const E = require("../build/lib/event-image.js");

const SERIAL = "T8172P1234567890";
const CODE = "1234567890";
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600, 7), Buffer.from([0xff, 0xd9])]);

/** A thumbnail as the cloud stores it: 41 bytes wrapper, 256 encrypted bytes, the rest in the clear. */
function wrapped(did) {
    const key = Buffer.from(sdk.getImageKey(SERIAL, did, CODE), "utf-8").subarray(0, 16);
    const c = createCipheriv("aes-128-ecb", key, null);
    c.setAutoPadding(false);
    return Buffer.concat([Buffer.from(`eufysecurity:${SERIAL}:${CODE}:`), c.update(JPEG.subarray(0, 256)), JPEG.subarray(256)]);
}

test("didWithSuffix reaches every value the SDK can compute", () => {
    for (let n = 0; n <= 36; n++) assert.equal(sdk.getIdSuffix(E.didWithSuffix(n)), n);
});

test("a thumbnail encrypted under another P2P id is readable, and the log holds no serial number", () => {
    const own = "EUPRAMB-123456-ABCDE";
    for (const real of ["EUPRAMB-987654-ABCDE", "EUPRAMB-999999-ABCDE", "not a P2P id"]) {
        const log = [];
        const data = wrapped(real);
        // what the tester sees: the beginning is garbage, the end is intact
        const wrong = sdk.decodeImageV1(data, own);
        assert.notEqual(wrong[0], 0xff);
        assert.deepEqual(wrong.subarray(-2), Buffer.from([0xff, 0xd9]));

        assert.deepEqual(E.decodeThumbnail(data, own, sdk, (m) => log.push(m)), JPEG);
        assert.match(log.join(), new RegExp(`of a T8172, code valid, .*readable with id number ${sdk.getIdSuffix(real)}$`));
        assert.ok(!log.join().includes(SERIAL));
        assert.deepEqual(E.decodeThumbnail(data, undefined, sdk, () => {}), JPEG);
    }
});

test("the camera's own P2P id is used first, other formats stay as they are", () => {
    const own = "EUPRAMB-123456-ABCDE";
    assert.deepEqual(E.decodeThumbnail(wrapped(own), own, sdk, () => assert.fail("nothing to report")), JPEG);
    assert.equal(E.decodeThumbnail(JPEG, own, sdk, assert.fail), JPEG);
});

test("a picture no key opens is reported", () => {
    const log = [];
    const data = wrapped("EUPRAMB-123456-ABCDE");
    data[60] ^= 1;
    data[41] ^= 1;
    assert.equal(E.decodeThumbnail(data, "EUPRAMB-123456-ABCDE", sdk, (m) => log.push(m)).length, JPEG.length);
    assert.match(log.join(), /no id number from 0 to 36 fits/);
});

test("the recording's path is not taken for a picture", () => {
    assert.deepEqual(
        E.stationImagePaths({ pic_filepath: "/a/snapshort.jpg", cover_path: "", file_path: "/a/20270101120000.zxvideo" }),
        ["/a/snapshort.jpg"],
    );
    // the event of a ring: only the recording is named, its picture lies next to it
    assert.deepEqual(E.stationImagePaths({ pic_filepath: "", file_path: "/a/20270101120000.zxvideo" }), ["/a/snapshort.jpg"]);
    // a picture of its own comes first
    assert.deepEqual(E.stationImagePaths({ pic_filepath: "/push/AI.jpg", file_path: "/a/1.zxvideo" }), ["/push/AI.jpg", "/a/snapshort.jpg"]);
    assert.deepEqual(E.stationImagePaths({ pic_filepath: "", file_path: "" }), []);
    assert.deepEqual(E.stationImagePaths({ file_path: "/a/b.jpg", pic_filepath: 5 }), ["/a/b.jpg"]);
    assert.deepEqual(E.stationImagePaths({}), []);
});

class Session extends EventEmitter {
    requestImage(file, opts) {
        this.asked = { file, opts };
    }
}

test("a picture is read from the HomeBase", async () => {
    const s = new Session();
    const p = E.requestStationImage(s, "/a.jpg", "user");
    assert.deepEqual(s.asked, { file: "/a.jpg", opts: { accountId: "user" } });
    s.emit("image", { file: "/other.jpg", data: Buffer.from("x") });
    s.emit("image", { file: "/a.jpg", data: JPEG });
    assert.equal(await p, JPEG);
    assert.equal(s.listenerCount("image"), 0);
});

test("a HomeBase that is silent or not connected ends in an error", async () => {
    const s = new Session();
    await assert.rejects(E.requestStationImage(s, "/a.jpg", undefined, undefined, 20), /did not answer/);
    s.requestImage = () => {
        throw new Error("not connected");
    };
    await assert.rejects(E.requestStationImage(s, "/a.jpg"), /not connected/);
    assert.equal(s.listenerCount("image"), 0);
});
