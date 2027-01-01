// Unit tests for the pure parts of the livestream module (go2rtc config, URLs, ffmpeg arguments).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const L = require("../build/lib/livestream.js");

const opts = { binary: async () => "go2rtc", ffmpeg: "/usr/bin/ffmpeg", apiPort: 1984, rtspPort: 8554, webrtcPort: 8555, hostname: "10.0.0.5" };

test("go2rtc config declares every stream (a push is only accepted for a configured stream)", () => {
    const c = L.go2rtcConfig(opts, ["CAM1", "CAM2"]);
    assert.deepEqual(c.streams, { CAM1: null, CAM2: null });
    assert.equal(c.api.listen, ":1984");
    assert.equal(c.rtsp.listen, ":8554");
    assert.equal(c.rtsp.username, undefined);
    assert.deepEqual(c.webrtc.candidates, ["10.0.0.5:8555", "stun:8555"]);
    assert.equal(c.ffmpeg.bin, "/usr/bin/ffmpeg");
});

test("RTSP credentials go into the config and the push URL, never into the player URL", () => {
    const o = { ...opts, rtspUsername: "u ser", rtspPassword: "p@ss" };
    assert.equal(L.go2rtcConfig(o, []).rtsp.username, "u ser");
    assert.equal(L.pushUrl(o, "CAM1"), "rtsp://u%20ser:p%40ss@127.0.0.1:8554/CAM1");
    assert.deepEqual(L.playerUrls(o, "CAM1"), {
        url: "http://10.0.0.5:1984/stream.html?src=CAM1",
        rtsp: "rtsp://10.0.0.5:8554/CAM1",
    });
});

test("bind: go2rtc listens on one address, the adapter and ffmpeg reach it there", () => {
    for (const bind of [undefined, "", "0.0.0.0", "::"]) {
        const o = { ...opts, bind };
        assert.equal(L.go2rtcConfig(o, []).api.listen, ":1984", String(bind));
        assert.equal(L.localHost(o), "127.0.0.1", String(bind));
    }
    const v4 = { ...opts, bind: "192.168.1.5" };
    const c = L.go2rtcConfig(v4, []);
    assert.equal(c.api.listen, "192.168.1.5:1984");
    assert.equal(c.rtsp.listen, "192.168.1.5:8554");
    assert.equal(c.webrtc.listen, "192.168.1.5:8555");
    assert.equal(L.pushUrl(v4, "CAM1"), "rtsp://192.168.1.5:8554/CAM1");
    assert.equal(L.listenAddress({ ...opts, bind: "fe80::1" }, 1984), "[fe80::1]:1984");
    // HTTPS: the adapter's own API port stays on loopback whatever the bind address
    const tls = L.go2rtcConfig({ ...v4, https: { cert: "C", key: "K" } }, []);
    assert.equal(tls.api.listen, "127.0.0.1:1985");
    assert.equal(tls.api.tls_listen, "192.168.1.5:1984");
});

test("usedPorts lists every listening port for js-controller's used-resources registry", () => {
    assert.deepEqual(L.usedPorts(opts), [
        { type: "tcpPort", data: { port: 1984 } },
        { type: "tcpPort", data: { port: 8554 } },
        { type: "tcpPort", data: { port: 8555 } },
        { type: "udpPort", data: { port: 8555 } },
    ]);
    const https = L.usedPorts({ ...opts, bind: "192.168.1.5", https: { cert: "c", key: "k" } });
    assert.deepEqual(https[0], { type: "tcpPort", data: { port: 1984, bind: "192.168.1.5" } });
    assert.deepEqual(https.at(-1), { type: "tcpPort", data: { port: 1985, bind: "127.0.0.1" } });
    assert.equal(L.usedPorts({ ...opts, bind: "0.0.0.0" })[0].data.bind, undefined);
});

test("ffmpeg copies video and encodes audio to AAC", () => {
    const v = L.ffmpegArgs("h264", undefined, "rtsp://x/CAM1");
    assert.deepEqual(v.slice(v.indexOf("-f"), v.indexOf("-f") + 4), ["-f", "h264", "-i", "pipe:0"]);
    assert.ok(!v.includes("pipe:3"));
    assert.ok(v.join(" ").includes("-map 0:v:0 -c:v copy"));
    assert.equal(v.at(-1), "rtsp://x/CAM1");

    const hevcAac = L.ffmpegArgs("h265", "aac-lc", "t").join(" ");
    assert.ok(hevcAac.includes("-f hevc -i pipe:0"));
    assert.ok(hevcAac.includes("-f aac -i pipe:3"));
    assert.ok(hevcAac.includes("-c:a aac"));

    const alaw = L.ffmpegArgs("h264", "g711a", "t").join(" ");
    assert.ok(alaw.includes("-f alaw -ar 16000 -ac 1 -i pipe:3"));
    assert.ok(alaw.includes("-c:a aac"));
});

test("LiveSession ends when no keyframe arrives and releases the camera", async () => {
    const { EventEmitter } = await import("node:events");
    const c = new EventEmitter();
    let stopped = false;
    c.stop = () => (stopped = true);
    let ended;
    new L.LiveSession(c, {
        stream: "CAM1",
        ffmpeg: "/nonexistent",
        target: "t",
        maxDurationMs: 0,
        firstFrameTimeoutMs: 50,
        log: { debug() {}, info() {}, warn() {} },
        onActive: () => assert.fail("must not become active"),
        onEnded: (r, retryable) => {
            ended = r;
            assert.equal(retryable, true);
        },
    });
    c.emit("video", { keyframe: false, codec: "h264", data: Buffer.alloc(4) }); // not decodable: ignored
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(ended, "no video keyframe from the camera");
    assert.equal(stopped, true);
});

test("the battery budget outlasts the maximum duration, for a start right after it", async () => {
    const { EventEmitter } = await import("node:events");
    const c = new EventEmitter();
    c.stop = () => undefined;
    const s = new L.LiveSession(c, {
        stream: "CAM1",
        ffmpeg: "/nonexistent",
        target: "t",
        maxDurationMs: 60_000,
        log: { debug() {}, info() {}, warn() {} },
        onActive() {},
        onEnded() {},
    });
    let extended;
    c.emit("budget", { graceMs: 5000, extend: (ms) => (extended = ms) });
    assert.ok(extended > 70_000 && extended <= 80_000, `extended by ${extended}`);
    s.stop();
});

test("LiveSession rejects an unsupported video codec", async () => {
    const { EventEmitter } = await import("node:events");
    const c = new EventEmitter();
    c.stop = () => undefined;
    let ended;
    new L.LiveSession(c, {
        stream: "CAM1",
        ffmpeg: "/nonexistent",
        target: "t",
        maxDurationMs: 0,
        log: { debug() {}, info() {}, warn() {} },
        onActive() {},
        onEnded: (r) => (ended = r),
    });
    c.emit("video", { keyframe: true, codec: "av1", data: Buffer.alloc(4) });
    assert.equal(ended, "unsupported video codec av1");
});

test("HTTPS: TLS on the player port, plain HTTP for the adapter on loopback next to it", () => {
    const o = { ...opts, https: { cert: "CERT", key: "KEY" } };
    const c = L.go2rtcConfig(o, ["CAM1"]);
    assert.deepEqual(c.api, { listen: "127.0.0.1:1985", tls_listen: ":1984", tls_cert: "CERT", tls_key: "KEY" });
    assert.equal(L.internalApiPort(o), 1985);
    assert.equal(L.internalApiPort(opts), 1984);
    assert.equal(L.playerUrls(o, "CAM1").url, "https://10.0.0.5:1984/stream.html?src=CAM1");
});

test("silent ADTS frame copies the camera's AAC-LC mono header and carries the silent block", () => {
    // ADTS header of AAC-LC, 16 kHz (index 8), mono, as the cameras send it
    const camera = Buffer.from([0xff, 0xf1, 0x60, 0x40, 0x10, 0x9f, 0xfc, 0x21, 0x00]);
    const silent = L.silentAdtsFrame(camera);
    assert.ok(silent);
    assert.equal(silent.length, 11);
    assert.equal(silent[0], 0xff);
    assert.equal(silent[2], 0x60); // same profile + sample rate index
    assert.equal(silent[3] >> 6, 1); // mono
    assert.equal(((silent[3] & 3) << 11) | (silent[4] << 3) | (silent[5] >> 5), 11); // frame length field
    assert.deepEqual([...silent.subarray(7)], [0x01, 0x18, 0x20, 0x07]);
    assert.equal(L.audioFrameMs(camera), 64);
    // stereo or non-AAC-LC: no silent frame (the block above is only valid for mono AAC-LC)
    assert.equal(L.silentAdtsFrame(Buffer.from([0xff, 0xf1, 0x60, 0x80, 0x10, 0x9f, 0xfc])), undefined);
    assert.equal(L.silentAdtsFrame(Buffer.from([0x00, 0x01, 0x02])), undefined);
});

test("a start may be repeated when the camera did not deliver, not after a stop", async () => {
    const { EventEmitter } = await import("node:events");
    const end = (act) => {
        const c = new EventEmitter();
        c.stop = () => {};
        let retry;
        const s = new L.LiveSession(c, {
            stream: "CAM1", ffmpeg: "/nonexistent", target: "t", maxDurationMs: 0,
            log: { debug() {}, info() {}, warn() {} },
            onActive() {},
            onEnded: (_r, retryable) => (retry = retryable),
        });
        act(c, s);
        return retry;
    };
    assert.equal(end((c) => c.emit("error", new Error("start not answered"))), true);
    assert.equal(end((_c, s) => s.stop()), false);
    assert.equal(end((c) => c.emit("video", { keyframe: true, codec: "av1", data: Buffer.alloc(4) })), false);
});

test("a go2rtc binary that cannot be started is reported at once", async () => {
    const s = new L.Go2rtcServer({ ...opts, binary: async () => "/nonexistent/go2rtc" }, { debug() {}, info() {}, warn() {} });
    await assert.rejects(s.ensure("CAM1"), /go2rtc failed to start: .*ENOENT/);
    assert.equal(s.running, false);
});

test("ffmpeg starts with the first sound, or at once without sound, not after the full wait", async () => {
    const { EventEmitter } = await import("node:events");
    const startedAfter = async (audio, feed) => {
        const c = new EventEmitter();
        c.stop = () => {};
        const t0 = Date.now();
        return new Promise((resolve) => {
            // a missing ffmpeg reports itself as soon as it is started
            new L.LiveSession(c, {
                stream: "CAM1", ffmpeg: "/nonexistent", target: "t", maxDurationMs: 0, audioProbeMs: 400, audio,
                log: { debug() {}, info() {}, warn() {} },
                onActive() {},
                onEnded: (reason) => {
                    assert.match(reason, /ffmpeg failed to start/);
                    resolve(Date.now() - t0);
                },
            });
            c.emit("video", { keyframe: true, codec: "h264", data: Buffer.alloc(4) });
            feed(c);
        });
    };
    const sound = (c) => c.emit("audio", { codec: "g711a", data: Buffer.alloc(4) });
    assert.ok((await startedAfter(true, sound)) < 300);
    assert.ok((await startedAfter(false, () => {})) < 300);
    assert.ok((await startedAfter(true, () => {})) >= 390);
});

/** A program in place of ffmpeg that runs until it is stopped. */
const idleFfmpeg = (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "eufy-next-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "ffmpeg");
    writeFileSync(file, "#!/bin/sh\nexec cat >/dev/null\n", { mode: 0o755 });
    return file;
};

test("a stream without pictures ends as stalled although sound still comes", { skip: process.platform === "win32" }, async (t) => {
    const { EventEmitter } = await import("node:events");
    const c = new EventEmitter();
    c.stop = () => {};
    const ended = await new Promise((resolve) => {
        new L.LiveSession(c, {
            stream: "CAM1", ffmpeg: idleFfmpeg(t), target: "t", maxDurationMs: 0, stallMs: 300,
            log: { debug() {}, info() {}, warn() {} },
            onActive() {},
            onEnded: (...a) => resolve({ a, after: Date.now() - last }),
        });
        let last = Date.now();
        const picture = () => ((last = Date.now()), c.emit("video", { keyframe: true, codec: "h264", data: Buffer.alloc(4) }));
        const video = setInterval(picture, 100);
        const audio = setInterval(() => c.emit("audio", { codec: "g711a", data: Buffer.alloc(4) }), 50);
        picture();
        setTimeout(() => clearInterval(video), 650); // longer than stallMs: pictures keep it alive
        t.after(() => (clearInterval(video), clearInterval(audio)));
    });
    assert.deepEqual(ended.a, ["the camera sends no more pictures", false, true]);
    assert.ok(ended.after >= 290 && ended.after < 600, `ended after ${ended.after} ms`);
});

test("the sound of the last stream starts ffmpeg at once; another sound is reported", async () => {
    const { EventEmitter } = await import("node:events");
    const adts = Buffer.from([0xff, 0xf1, 0x60, 0x40, 0x10, 0x9f, 0xfc, 0x21, 0x00]);
    const run = (audioProfile, feed) => {
        const c = new EventEmitter();
        c.stop = () => {};
        const learned = [];
        const t0 = Date.now();
        return new Promise((resolve) => {
            new L.LiveSession(c, {
                stream: "CAM1", ffmpeg: "/nonexistent", target: "t", maxDurationMs: 0, audioProbeMs: 400, audioProfile,
                onAudioProfile: (p) => learned.push(p),
                log: { debug() {}, info() {}, warn() {} },
                onActive() {},
                onEnded: () => resolve({ ms: Date.now() - t0, learned }),
            });
            c.emit("video", { keyframe: true, codec: "h264", data: Buffer.alloc(4) });
            feed(c);
        });
    };
    const aac = (c) => c.emit("audio", { codec: "aac-lc", data: adts });
    const [profile] = (await run(undefined, aac)).learned;
    assert.equal(profile.codec, "aac-lc");
    const again = await run(profile, () => {});
    assert.ok(again.ms < 300, `${again.ms} ms`);
    assert.deepEqual((await run(profile, aac)).learned, []);
    assert.equal((await run(profile, (c) => c.emit("audio", { codec: "g711a", data: Buffer.alloc(4) }))).learned[0].codec, "g711a");
});

test("a stream ends after its last player left, not before the first one came", { skip: process.platform === "win32" }, async (t) => {
    const { EventEmitter } = await import("node:events");
    let unwatchedMs;
    const run = (counts, ms) =>
        new Promise((resolve) => {
            const c = new EventEmitter();
            c.stop = () => {};
            let polls = 0;
            const s = new L.LiveSession(c, {
                stream: "CAM1", ffmpeg: idleFfmpeg(t), target: "t", maxDurationMs: 0, audio: false, stallMs: 60_000,
                idleMs: 100, unwatchedMs: () => unwatchedMs?.(), viewers: async () => counts[Math.min(polls++, counts.length - 1)],
                log: { debug() {}, info() {}, warn() {} },
                onActive() {},
                onEnded: (reason, again) => resolve({ reason, again, polls }),
            });
            c.emit("video", { keyframe: true, codec: "h264", data: Buffer.alloc(4) });
            setTimeout(() => s.stop("test over"), ms);
        });
    assert.equal((await run([0], 700)).reason, "test over");
    assert.equal((await run([1], 700)).reason, "test over");
    assert.equal((await run([1, undefined], 700)).reason, "test over");
    const left = await run([0, 2, 1, 0], 3000);
    assert.equal(left.reason, "nobody is watching any more");
    assert.equal(left.again, false);
    assert.ok(left.polls >= 4);
    // started for an event: it ends when nobody opens it, but not once somebody has
    unwatchedMs = () => 200;
    assert.equal((await run([0], 3000)).reason, "nobody is watching any more");
    assert.equal((await run([0, 1], 700)).reason, "test over");
});
