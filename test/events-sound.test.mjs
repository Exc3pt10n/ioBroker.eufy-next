// Unit tests for the event list, recordings of the camera, announcements and the fixed livestream addresses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { promisify } from "node:util";

const require = createRequire(import.meta.url);
const ffmpeg = require("ffmpeg-static");
const { EventHistory, recognisedPerson } = require("../build/lib/event-history.js");
const R = require("../build/lib/recording.js");
const A = require("../build/lib/announce.js");
const { OnDemandServer, fixedStream } = require("../build/lib/on-demand.js");
const L = require("../build/lib/livestream.js");
const T = require("../build/lib/talk.js");

const entry = (time) => ({ time, device: "CAM", name: "Door", event: "motion", image: "" });
const dir = (t) => {
    const d = mkdtempSync(path.join(tmpdir(), "eufy-next-"));
    t.after(() => rmSync(d, { recursive: true, force: true }));
    return d;
};

test("the event list keeps the newest events and survives a restart", () => {
    const h = new EventHistory(2);
    const [a, b, c] = [entry(1), entry(2), entry(3)];
    assert.deepEqual(h.add(a), []);
    h.setImage(a, "a.jpg");
    h.add(b);
    assert.deepEqual(h.add(c), [a]);
    assert.equal(h.setImage(a, "late.jpg"), false);
    assert.equal(h.shows("a.jpg"), false);
    const again = new EventHistory(5);
    again.load(JSON.stringify(h));
    assert.deepEqual(JSON.parse(JSON.stringify(again)).map((e) => e.time), [3, 2]);
    for (const bad of [null, "", "{}", '[{"time":"x"},null]']) {
        again.load(bad);
        assert.equal(JSON.stringify(again), "[]");
    }
});

test("events with the same thumbnail share its picture, whichever comes first", () => {
    const h = new EventHistory(5);
    const [a, b, c, other] = [entry(1), entry(2), entry(3), entry(4)];
    h.add(a, "https://x/1");
    h.add(b, "https://x/1");
    h.add(other, "https://x/2");
    h.setImage(a, "1.jpg");
    h.add(c, "https://x/1");
    assert.deepEqual([a, b, c, other].map((e) => e.image), ["1.jpg", "1.jpg", "1.jpg", ""]);
});

test("the recording is found in the paths of an event", () => {
    const folder = "/zx/hdd_data0/Camera01/202701/20270101120000/";
    const hb3 = { recording: "20270101120000", cipherId: 0, storagePath: `${folder}20270101120000.zxvideo` };
    assert.deepEqual(R.recordingOf({ file_path: `${folder}20270101120000.zxvideo` }), hb3);
    assert.deepEqual(R.recordingOf({ file_path: "", pic_filepath: `${folder}snapshort.jpg` }), hb3);
    assert.deepEqual(R.recordingOf({ file_path: "/media/mmcblk0p1/Camera00/h265_20270101120000.dat", cipher: 7 }), {
        recording: "h265_20270101120000",
        cipherId: 7,
    });
    assert.equal(R.recordingOf({ file_path: "/x/y.jpg", cipher: 7 }), undefined);
    assert.equal(R.recordingOf({}), undefined);
});

test("a recording becomes an MP4 file of the right length", async (t) => {
    const d = dir(t);
    for (const [codec, encoder, format] of [["h264", "libx264", "h264"], ["h265", "libx265", "hevc"]]) {
        const video = execFileSync(ffmpeg, ["-loglevel", "quiet", "-f", "lavfi", "-i", "testsrc=size=160x120:rate=10", "-t", "3", "-c:v", encoder, "-bf", "0", "-pix_fmt", "yuv420p", "-f", format, "pipe:1"], { stdio: ["ignore", "pipe", "ignore"] });
        const audio = execFileSync(ffmpeg, ["-loglevel", "quiet", "-f", "lavfi", "-i", "sine=sample_rate=16000", "-t", "3", "-ac", "1", "-c:a", "aac", "-f", "adts", "pipe:1"]);
        const file = path.join(d, `${codec}.mp4`);
        await R.writeRecording({ video, audio, codec, fps: 10 }, { ffmpeg, file });
        const info = await promisify(execFile)(ffmpeg, ["-i", file, "-f", "null", "-"]).then((x) => x.stderr);
        assert.match(info, /Duration: 00:00:0(2\.9|3\.[01])/, codec);
        assert.match(info, codec === "h264" ? /Video: h264/ : /Video: hevc.*hvc1/);
        assert.match(info, /Audio: aac/);
        assert.match(info, /frame= *30\b/);
    }
    assert.deepEqual(readdirSync(d).sort(), ["h264.mp4", "h265.mp4"]); // no leftovers
    await assert.rejects(R.writeRecording({ video: Buffer.alloc(0), fps: 1 }, { ffmpeg, file: path.join(d, "x") }), /no video/);
});

/** A talkback that reports `finished` once its input ended, or whatever the test wants. */
class Talk extends EventEmitter {
    constructor(o = {}) {
        super();
        Object.assign(this, { codec: "aac-lc", channels: 1, stopped: 0, bytes: 0 }, o);
    }
    writable() {
        return new Writable({
            write: (c, _e, cb) => ((this.bytes += c.length), cb()),
            final: (cb) => (setImmediate(() => this.emit(this.ends ?? "finished")), cb()),
        });
    }
    async stop() {
        this.stopped++;
    }
}
const say = (talk, o = {}) =>
    A.announce({
        open: async () => talk,
        sound: async (channels) => Buffer.alloc(10 * channels, 1),
        delay: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 200))),
        signal: new AbortController().signal,
        ...o,
    });

test("an announcement is played in the camera's channel count and the speaker closed", async () => {
    const mono = new Talk();
    await say(mono);
    assert.deepEqual([mono.bytes, mono.stopped], [10, 1]);
    const stereo = new Talk({ channels: 2 });
    await say(stereo);
    assert.equal(stereo.bytes, 20);
});

test("an announcement that fails says why and closes the speaker", async () => {
    const eld = new Talk({ codec: "aac-eld" });
    await assert.rejects(say(eld), /needs aac-eld/);
    assert.equal(eld.stopped, 1);
    await assert.rejects(say(new Talk({ ends: "stop" })), /closed the connection/);
    await assert.rejects(say(new Talk({ ends: "nothing" })), /closed the connection/);
    await assert.rejects(say(new Talk(), { sound: () => Promise.reject(new Error("no file")), open: () => assert.fail("camera woken up") }), /no file/);
});

test("sounds become AAC at 16 kHz; only files and web addresses are read", async (t) => {
    const wav = path.join(dir(t), "a b.wav");
    execFileSync(ffmpeg, ["-loglevel", "quiet", "-f", "lavfi", "-i", "sine=sample_rate=44100", "-t", "2", wav]);
    const adts = await A.loadSound(ffmpeg, wav, 1);
    assert.equal(adts[0], 0xff);
    assert.equal((adts[2] >> 2) & 15, 8); // 16 kHz
    assert.ok(Math.abs(A.soundMs(adts) - 2000) < 200, String(A.soundMs(adts)));
    for (const bad of ["a.wav", "concat:/etc/hosts", "/does/not/exist.mp3"]) {
        await assert.rejects(A.loadSound(ffmpeg, bad, 1), /neither an existing file/);
    }
});

test("go2rtc's source for a fixed address asks the adapter and prints the stream's address", async (t) => {
    const asked = [];
    const s = new OnDemandServer(async (stream) => {
        asked.push(stream);
        if (stream !== "CAM") throw new Error("camera asleep");
        return "rtsp://127.0.0.1:8554/CAM";
    });
    await s.listen();
    t.after(() => s.close());
    const run = (source) => {
        const [, node, script, url] = /^echo:"(.+?)" "(.+?)" (\S+)$/.exec(source);
        return promisify(execFile)(node, [script, url]);
    };
    assert.equal((await run(s.source("CAM"))).stdout, "rtsp://127.0.0.1:8554/CAM");
    await assert.rejects(run(s.source("B")), /camera asleep/);
    await assert.rejects(run(s.source("CAM").replace(/\/[0-9a-f]{32}\//, "/guess/")), /HTTP 404/);
    assert.deepEqual(asked, ["CAM", "B"]);

    const c = L.go2rtcConfig({ apiPort: 1, rtspPort: 2, webrtcPort: 3, hostname: "h", ffmpeg, onDemandSource: (x) => s.source(x) }, ["CAM"]);
    assert.deepEqual(Object.keys(c.streams), ["CAM", fixedStream("CAM")]);
    assert.equal(c.streams.CAM, null);
});

test("a recognised face has a name and a number, anything else is unknown", () => {
    const nobody = { name: "", id: 0 };
    assert.deepEqual(recognisedPerson({ person_id: 4, nick_name: "Anna" }), { name: "Anna", id: 4 });
    for (const e of [{}, { nick_name: "Doorbell" }, { person_id: 4, nick_name: "" }, { person_id: 0, nick_name: "x" }]) {
        assert.deepEqual(recognisedPerson(e), nobody);
    }
});

/** A camera's speaker that collects what it is given. */
function speaker(codec = "aac-lc") {
    const s = new EventEmitter();
    const chunks = [];
    Object.assign(s, { codec, channels: 1, stopped: 0, sound: () => Buffer.concat(chunks) });
    s.writable = () => new Writable({ write: (c, _e, cb) => (chunks.push(c), cb()) });
    s.stop = async () => void s.stopped++;
    return s;
}
/** Microphone data at its real pace. */
function speak(to) {
    const timer = setInterval(() => to.write(Buffer.alloc(3200, 1)), 100);
    return () => clearInterval(timer);
}

test("a microphone reaches the speaker while it is being used", async () => {
    const s = speaker();
    const mic = new PassThrough();
    const quiet = speak(mic);
    const opts = { ffmpeg, microphone: mic, open: async () => s, maxMs: 0, signal: new AbortController().signal };
    const done = T.talk(opts);
    await new Promise((r) => setTimeout(r, 1500));
    assert.ok(s.sound().length > 500, "sound arrives before the end");
    quiet();
    mic.end();
    await done;
    assert.equal(A.soundMs(s.sound()) > 1000, true);
    assert.equal(s.stopped, 1);
});

test("a conversation ends at its maximum and is refused by a speaker with another codec", async () => {
    for (const [codec, maxMs, error] of [["aac-lc", 500], ["aac-eld", 0, /needs aac-eld/]]) {
        const s = speaker(codec);
        const mic = new PassThrough();
        const quiet = speak(mic);
        const t0 = Date.now();
        const done = T.talk({ ffmpeg, microphone: mic, open: async () => s, maxMs, signal: new AbortController().signal });
        await (error ? assert.rejects(done, error) : done);
        assert.ok(Date.now() - t0 < 2500);
        assert.equal(s.stopped, 1);
        // the page is still open: the answer that lets go2rtc start the next conversation has to wait
        let silent = false;
        const wait = T.untilSilent(mic).then(() => (silent = true));
        await new Promise((r) => setTimeout(r, 300));
        assert.equal(silent, false);
        quiet();
        mic.destroy();
        await wait;
    }
});

test("a microphone without sound wakes no camera", async () => {
    const mic = new PassThrough();
    const first = T.firstSound(mic);
    mic.destroy();
    assert.equal(await first, false);
});

test("go2rtc's helper passes the microphone to the adapter", async (t) => {
    let heard = 0;
    const server = new OnDemandServer(assert.fail, async (stream, mic) => {
        assert.equal(stream, "CAM1");
        for await (const chunk of mic) heard += chunk.length;
    });
    await server.listen();
    t.after(() => server.close());
    const sources = server.talkSources("CAM1");
    assert.equal(new Set(sources).size, 3);
    const source = sources[1];
    assert.match(source, /^exec:.*#backchannel=1#audio=s16le\/16000#format=pcm$/);
    const [, node, script, url] = /^exec:"(.+)" "(.+)" (\S+?)#/.exec(source);
    const proc = spawn(node, [script, url], { stdio: ["pipe", "inherit", "inherit"] });
    proc.stdin.end(Buffer.alloc(5000));
    assert.equal(await new Promise((r) => proc.on("exit", r)), 0);
    assert.equal(heard, 5000);
});

test("the talk stream exists only when it is wanted", () => {
    const o = { apiPort: 1984, rtspPort: 8554, webrtcPort: 8555, hostname: "host", ffmpeg, https: { cert: "c", key: "k" } };
    assert.deepEqual(Object.keys(L.go2rtcConfig(o, ["CAM1"]).streams), ["CAM1"]);
    assert.deepEqual(L.go2rtcConfig({ ...o, talkSources: (s) => [`exec:${s}`] }, ["CAM1"]).streams.CAM1_talk, ["exec:CAM1"]);
    assert.equal(L.talkUrl(o, "CAM1"), "https://host:1984/webrtc.html?src=CAM1_talk&media=microphone");
});
