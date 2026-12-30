// Unit tests for the go2rtc download (no network: archives are built here).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { deflateRawSync, gzipSync } from "node:zlib";

const require = createRequire(import.meta.url);
const B = require("../build/lib/go2rtc-binary.js");
const R = require("../build/lib/go2rtc-release.js");

const PROGRAM = Buffer.from("#!program ".repeat(100));

function tarGz(name, data) {
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write(data.length.toString(8).padStart(11, "0"), 124);
    h.write("0", 156);
    return gzipSync(Buffer.concat([h, data, Buffer.alloc((512 - (data.length % 512)) % 512 + 1024)]));
}
function zip(name, data) {
    const packed = deflateRawSync(data);
    const local = Buffer.alloc(30);
    local.write("PK\x03\x04", 0, "latin1");
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.write("PK\x01\x02", 0, "latin1");
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt16LE(name.length, 28);
    const end = Buffer.alloc(22);
    end.write("PK\x05\x06", 0, "latin1");
    end.writeUInt16LE(1, 10);
    end.writeUInt32LE(30 + name.length + packed.length, 16);
    return Buffer.concat([local, Buffer.from(name), packed, central, Buffer.from(name), end]);
}
const TAR = tarGz("go2rtc_linux_amd64", PROGRAM);
const ZIP = zip("go2rtc_windows_amd64.exe", PROGRAM);
const sha = (b) => createHash("sha256").update(b).digest("hex");

function setup(o = {}) {
    const dir = path.join(mkdtempSync(path.join(os.tmpdir(), "go2rtc-")), "go2rtc");
    const urls = [];
    const warnings = [];
    const bin = new B.Go2rtcBinary({
        dir,
        version: "9.9.9",
        platform: "linux-x64",
        files: { "linux-x64": { file: "a.tar.gz", sha256: sha(TAR) }, "win32-x64": { file: "a.zip", sha256: sha(ZIP) } },
        download: async (url) => (urls.push(url), url.endsWith(".zip") ? ZIP : TAR),
        log: { info() {}, warn: (m) => warnings.push(m) },
        ...o,
    });
    return { dir, urls, warnings, bin };
}

test("the release list has a file and a checksum for every platform ioBroker runs on", () => {
    assert.match(R.GO2RTC_VERSION, /^\d+\.\d+\.\d+$/);
    for (const p of ["linux-x64", "linux-arm64", "linux-arm", "linux-armv6", "win32-x64", "darwin-x64", "darwin-arm64"]) {
        assert.match(R.GO2RTC_FILES[p].sha256, /^[0-9a-f]{64}$/, p);
    }
    assert.ok(B.hasGo2rtcFor());
    assert.equal(B.hasGo2rtcFor("aix-ppc64"), false);
});

test("downloads once, unpacks and removes other releases", async () => {
    const s = setup();
    const [a, b] = await Promise.all([s.bin.get(), s.bin.get()]);
    assert.equal(a, b);
    assert.deepEqual(s.urls, ["https://github.com/AlexxIT/go2rtc/releases/download/v9.9.9/a.tar.gz"]);
    assert.deepEqual(readFileSync(a), PROGRAM);
    if (process.platform !== "win32") assert.equal(statSync(a).mode & 0o111, 0o111);
    rmSync(a);
    writeFileSync(path.join(s.dir, "go2rtc-1.0.0"), "old");
    await s.bin.get();
    await s.bin.get();
    assert.equal(s.urls.length, 2);
    assert.deepEqual(readdirSync(s.dir), ["go2rtc-9.9.9"]);
});

test("Windows: the program comes from a zip file and ends with .exe", async () => {
    const s = setup({ platform: "win32-x64" });
    const f = await s.bin.get();
    assert.equal(path.basename(f), "go2rtc-9.9.9.exe");
    assert.deepEqual(readFileSync(f), PROGRAM);
});

test("a file with a wrong checksum is refused and nothing is stored", async () => {
    const s = setup({ download: async () => tarGz("go2rtc_linux_amd64", Buffer.from("something else")) });
    await assert.rejects(s.bin.get(), /checksum of a\.tar\.gz is wrong/);
    assert.equal(existsSync(s.dir), false);
});

test("without a connection an older release is used; the next call tries again", async () => {
    let online = true;
    const s = setup({ download: async () => (online ? TAR : Promise.reject(new Error("offline"))) });
    const f = await s.bin.get();
    writeFileSync(path.join(s.dir, "go2rtc-1.0.0"), "old");
    rmSync(f);
    online = false;
    assert.equal(path.basename(await s.bin.get()), "go2rtc-1.0.0");
    assert.match(s.warnings[0], /offline.*using go2rtc-1\.0\.0/);
    online = true;
    assert.equal(await s.bin.get(), f);
});
