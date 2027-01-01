"use strict";
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { tests } = require("@iobroker/testing");

// Starts the adapter in a real js-controller test environment. Without credentials it must stay alive,
// create its instance objects and report that it needs credentials — no crash, no network.
tests.integration(path.join(__dirname, ".."), {
    allowedExitCodes: [11],
    defineAdditionalTests({ suite }) {
        suite("Start without credentials", (getHarness) => {
            it("reports missing credentials and stays disconnected", async function () {
                this.timeout(60_000);
                const harness = getHarness();
                await harness.startAdapterAndWait();
                await new Promise((r) => setTimeout(r, 3000));
                const status = await harness.states.getStateAsync("eufy-next.0.info.loginStatus");
                const conn = await harness.states.getStateAsync("eufy-next.0.info.connection");
                if (!status || status.val !== "no_credentials") {
                    throw new Error(`unexpected loginStatus: ${JSON.stringify(status)}`);
                }
                if (!conn || conn.val !== false) {
                    throw new Error(`unexpected connection: ${JSON.stringify(conn)}`);
                }
                const obj = await harness.objects.getObjectAsync("eufy-next.0.auth.verifyCode");
                if (!obj || !obj.common.write) {
                    throw new Error("auth.verifyCode missing");
                }
            });
        });

        // End-to-end against fake-sdk.mjs: fake cloud, REAL SDK capability objects.
        suite("Devices (fake cloud, real SDK capability objects)", (getHarness) => {
            const fs = require("node:fs");
            const os = require("node:os");
            const logFile = path.join(os.tmpdir(), `eufy-next-fake-${process.pid}.log`);
            const sent = () =>
                fs.existsSync(logFile)
                    ? fs.readFileSync(logFile, "utf-8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
                    : [];
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
            const P = "eufy-next.0.T8420FAKE0001";
            const LIVE_PORT = 18984;

            async function waitFor(fn, what, timeout = 15_000) {
                const end = Date.now() + timeout;
                for (;;) {
                    const v = await fn();
                    if (v) return v;
                    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
                    await sleep(250);
                }
            }

            it("logs in with 2FA, builds the device tree, handles events and commands", async function () {
                this.timeout(300_000);
                const harness = getHarness();
                fs.rmSync(logFile, { force: true });
                // fresh login: drop a session persisted by an earlier run
                fs.rmSync(path.join(harness["testDir"], "iobroker-data", "eufy-next.0"), { recursive: true, force: true });
                await harness.changeAdapterConfig("eufy-next", {
                    native: {
                        email: "test@example.invalid",
                        password: "secret",
                        countryCode: "de",
                        eventResetSec: 0,
                        liveHostname: "127.0.0.1",
                        // setting name before 0.8.0: the adapter moves it to "port" on start
                        liveApiPort: LIVE_PORT,
                        liveRtspPort: LIVE_PORT + 1,
                        liveWebrtcPort: LIVE_PORT + 2,
                        // long enough for a slow start at 3 fps plus the checks below (Windows needed ~4 s to start)
                        liveMaxDurationSec: 30,
                        liveIdleSec: 2,
                        clipDurationSec: 3,
                        liveOnDemand: true,
                        liveTalk: true,
                        livePrewarmSec: 5,
                    },
                });
                // an object an older version generated for a write the device has no evidence for
                await harness.objects.setObjectAsync(`${P}.light.setObsolete`, {
                    type: "state",
                    common: { name: "obsolete", type: "boolean", role: "switch", read: false, write: true },
                    native: {},
                });
                // the same on a camera whose product description is missing: its manifest is incomplete, so this must stay
                const UNDESCRIBED = "eufy-next.0.T8410FAKE0002";
                await harness.objects.setObjectAsync(`${UNDESCRIBED}.camera.statusLed`, {
                    type: "state",
                    common: { name: "Status led", type: "boolean", role: "switch", read: true, write: true },
                    native: {},
                });
                // test media for the fake camera: H.264 with AUD separators + 16 kHz mono AAC (ADTS)
                const { execFileSync } = require("node:child_process");
                const ffmpeg = require("ffmpeg-static");
                const h264 = path.join(os.tmpdir(), "eufy-next-test.h264");
                const aac = path.join(os.tmpdir(), "eufy-next-test.aac");
                const stall = path.join(os.tmpdir(), "eufy-next-test.stall");
                const event = path.join(os.tmpdir(), "eufy-next-test.event");
                fs.rmSync(stall, { force: true });
                fs.rmSync(event, { force: true });
                execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15",
                    "-t", "4", "-c:v", "libx264", "-g", "3", "-pix_fmt", "yuv420p", "-x264-params", "aud=1", "-f", "h264", h264]);
                execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000",
                    "-t", "4", "-ac", "1", "-c:a", "aac", "-f", "adts", aac]);
                await harness.startAdapter({
                    // --import takes a URL: a bare absolute path fails on Windows ("Received protocol 'd:'").
                    NODE_OPTIONS: `--import=${pathToFileURL(path.join(__dirname, "fixtures", "sdk-hook.mjs")).href}`,
                    FAKE_SDK_LOG: logFile,
                    FAKE_SDK_H264: h264,
                    FAKE_SDK_AAC: aac,
                    FAKE_SDK_STALL: stall,
                    FAKE_SDK_EVENT: event,
                    // like a battery camera: few frames per second, so ffmpeg needs a while before go2rtc has data
                    FAKE_SDK_FPS: "3",
                    // and sound in bursts with long pauses (a browser player froze on that before silence was filled in)
                    FAKE_SDK_AUDIO: "sparse",
                });
                const st = (id) => harness.states.getStateAsync(id);

                await waitFor(async () => (await st("eufy-next.0.info.loginStatus"))?.val === "2fa", "2fa status");
                if (!sent().some((e) => e.type === "construct" && e.countryCode === "DE" && e.openudid)) {
                    throw new Error("client not constructed with normalised country code + identity");
                }

                await harness.states.setStateAsync("eufy-next.0.auth.verifyCode", { val: "123456", ack: false });
                await waitFor(async () => (await st("eufy-next.0.info.connection"))?.val === true, "connection");

                // the old player port setting was moved to the standard name
                const inst = await harness.objects.getObjectAsync("system.adapter.eufy-next.0");
                if (inst.native.port !== LIVE_PORT || "liveApiPort" in inst.native) {
                    throw new Error(`config migration: ${JSON.stringify({ port: inst.native.port, old: inst.native.liveApiPort })}`);
                }

                // device + info
                const devObj = await harness.objects.getObjectAsync(P);
                if (!devObj || devObj.type !== "device" || devObj.common.name !== "Fake Garage") {
                    throw new Error(`device object: ${JSON.stringify(devObj)}`);
                }
                if ((await st(`${P}.info.modelName`))?.val !== "T8420") throw new Error("info.modelName");
                if ((await st(`${P}.info.unreachable`))?.val !== false) throw new Error("info.unreachable");

                if (await harness.objects.getObjectAsync(`${P}.light.setObsolete`)) throw new Error("stale object kept");
                if (!(await harness.objects.getObjectAsync(`${UNDESCRIBED}.info.model`))) throw new Error("undescribed camera missing");
                if (!(await harness.objects.getObjectAsync(`${UNDESCRIBED}.camera.statusLed`))) {
                    throw new Error("object removed although the product description is missing");
                }
                // settings that exist only through the product description
                const led = await harness.objects.getObjectAsync(`${P}.camera.statusLed`);
                if (!led?.common.write || led.common.role !== "switch") throw new Error(`camera.statusLed: ${JSON.stringify(led?.common)}`);

                // reads with initial values, generated from the manifest
                const spot = await harness.objects.getObjectAsync(`${P}.light.spotlightEnabled`);
                if (!spot || spot.common.type !== "boolean" || !spot.common.write || spot.common.role !== "switch") {
                    throw new Error(`light.spotlightEnabled: ${JSON.stringify(spot && spot.common)}`);
                }
                if ((await st(`${P}.light.brightness`))?.val !== 40) throw new Error("brightness initial");
                const lockBtn = await harness.objects.getObjectAsync(`${P}.lock.lock`);
                if (!lockBtn || lockBtn.common.role !== "button") throw new Error("lock.lock button");

                // propertyChanged("battery") reaches the read backed by that property. Since SDK 0.6 a device with
                // `lock` reads param 1101 only as lock.battery (battery.level is withheld so both do not claim it).
                await waitFor(async () => (await st(`${P}.lock.battery`))?.val === 55, "lock.battery = 55");
                if (await harness.objects.getObjectAsync(`${P}.battery.level`)) throw new Error("battery.level beside lock.battery");

                // events
                await waitFor(async () => (await st(`${P}.events.motion.triggered`))?.val === true, "motion event");
                const payload = JSON.parse(String((await st(`${P}.events.motion.payload`)).val));
                if (payload.thumbnailUrl !== "https://example.invalid/t.jpg") throw new Error("motion payload");
                // the adapter writes events.lastEvent after events.<name>.triggered: wait for it instead of reading once
                // (a fast runner read the old value in between)
                await waitFor(async () => (await st(`${P}.events.lastEvent`))?.val === "motion", "lastEvent = motion");

                // Commands go through the real SDK setters/actions. The SDK refuses writes whose wire format is not
                // verified for this (synthetic) device — lock.lock and arming.setMode here, which need a
                // real account identity — and the adapter must log
                // that and carry on; the verified ones reach the command sink.
                await harness.states.setStateAsync(`${P}.light.spotlightEnabled`, { val: true, ack: false });
                await harness.states.setStateAsync(`${P}.lock.lock`, { val: true, ack: false });
                await harness.states.setStateAsync(`${P}.light.brightness`, { val: 70, ack: false });
                await harness.states.setStateAsync(`${P}.arming.mode`, { val: 0, ack: false });
                const commands = () => sent().filter((e) => e.type === "command" || e.type === "setProperty");
                await waitFor(() => commands().length >= 1, "brightness command");
                console.log("commands:", JSON.stringify(commands()));
                // still alive and connected after the refused writes
                await sleep(1000);
                if ((await st("eufy-next.0.info.connection"))?.val !== true) throw new Error("lost connection");

                // snapshot from the motion event (fake stored thumbnail), also as data URL
                await waitFor(async () => (await st(`${P}.snapshot.url`))?.val, "snapshot.url");
                await waitFor(async () => String((await st(`${P}.snapshot.dataUrl`))?.val ?? "").startsWith("data:image/jpeg;base64,/9j/"), "snapshot.dataUrl");
                // live snapshot: the SDK answers snapshotLive() with { jpeg, width, height }, not with the JPEG itself
                await harness.states.setStateAsync(`${P}.snapshot.refreshLive`, { val: true, ack: false });
                await waitFor(async () => (await st(`${P}.snapshot.dataUrl`))?.val === "data:image/jpeg;base64,/9j/4P/Z", "live snapshot stored");

                // 2FA code requested by e-mail (default)
                if (!sent().some((e) => e.type === "login" && e.messageType === 2)) throw new Error("login without messageType 2");

                // station: P2P session state + reboot (the fake camera is its own station)
                await waitFor(async () => (await st(`${P}.station.p2pConnected`))?.val === true, "station.p2pConnected");
                await harness.states.setStateAsync(`${P}.station.reboot`, { val: true, ack: false });
                await waitFor(() => sent().some((e) => e.type === "reboot" && e.sn === "T8420FAKE0001"), "reboot call");

                // PTZ presets through the SDK's real preset sub-API (6035 = go to preset; 6032 saves one)
                const before = sent().length;
                await harness.states.setStateAsync(`${P}.ptz.presetGoto`, { val: 2, ack: false });
                await waitFor(() => sent().slice(before).some((e) => e.type === "command" && e.cmd.param === 6035 && e.cmd.data.value === 2), "preset goto command");
                // zoom (6203): a state only where the SDK offers it
                await harness.states.setStateAsync(`${P}.ptz.zoom`, { val: 2, ack: false });
                await waitFor(() => sent().some((e) => e.type === "command" && JSON.stringify(e.cmd).includes('"dstZoom":2')), "zoom command");
                await waitFor(async () => (await st(`${P}.ptz.zoom`))?.ack === true, "zoom acknowledged");
                if (await harness.objects.getObjectAsync(`${P}.ptz.presets`)) throw new Error("ptz.presets without a list() API");
                if (!(await harness.objects.getObjectAsync(`${P}.doorbell.quickResponse`))) throw new Error("doorbell.quickResponse missing");

                // sendTo: listActions + callAction (nested sub-API path), and refusal of a non-action
                const sendTo = (command, message) =>
                    new Promise((resolve) => harness.sendTo("eufy-next.0", command, message, resolve));
                const list = await sendTo("listActions", { sn: "T8420FAKE0001" });
                if (!list.result?.ptz?.described?.some((a) => a.name === "setRotationSpeed")) throw new Error(`listActions: ${JSON.stringify(list)}`);
                const ptzActions = [...list.result.ptz.described.map((a) => a.name), ...list.result.ptz.undescribed];
                if (!ptzActions.includes("preset")) throw new Error("listActions: preset missing");
                const n = sent().length;
                const res = await sendTo("callAction", { sn: "T8420FAKE0001", capability: "ptz", action: "preset.save", args: [3] });
                if (res.error) throw new Error(`callAction: ${res.error}`);
                await waitFor(() => sent().slice(n).some((e) => e.type === "command"), "preset save command");
                const bad = await sendTo("callAction", { sn: "T8420FAKE0001", capability: "ptz", action: "constructor" });
                if (!bad.error) throw new Error("callAction accepted a non-action");

                // Livestream: real go2rtc + ffmpeg, fed by the fake camera's H.264/AAC frames.
                const start = await harness.objects.getObjectAsync(`${P}.livestream.start`);
                if (!start || start.common.role !== "button.start") throw new Error("livestream.start missing");
                if ((await st(`${P}.livestream.active`))?.val !== false) throw new Error("livestream active before start");
                await harness.states.setStateAsync(`${P}.livestream.start`, { val: true, ack: false });
                await waitFor(async () => (await st(`${P}.livestream.active`))?.val === true, "livestream active", 30_000);
                if (sent().filter((e) => e.type === "liveFailed").length !== 2) throw new Error("two starts did not fail as intended");
                const url = (await st(`${P}.livestream.url`)).val;
                if (url !== `http://127.0.0.1:${LIVE_PORT}/stream.html?src=T8420FAKE0001`) throw new Error(`url ${url}`);
                if ((await st(`${P}.livestream.rtsp`)).val !== `rtsp://127.0.0.1:${LIVE_PORT + 1}/T8420FAKE0001`) throw new Error("rtsp url");

                // active=true must mean the player can play: go2rtc already has the camera's stream at this moment
                // (a player opened earlier showed "streams: unknown error" on low-frame-rate cameras)
                const now = await fetch(`http://127.0.0.1:${LIVE_PORT}/api/streams`).then((x) => x.json());
                if (!now?.T8420FAKE0001?.producers?.some((p) => (p.medias || []).length)) {
                    throw new Error(`active=true but go2rtc has no producer yet: ${JSON.stringify(now)}`);
                }
                if ((await st(`${P}.livestream.error`))?.val !== "") throw new Error("livestream.error not empty after a good start");

                // the camera's sound stopped after a short burst; the audio track must keep growing all the same
                // (filled with silence), or a browser player (MSE) freezes the picture
                const audioRx = async () => {
                    const r = await fetch(`http://127.0.0.1:${LIVE_PORT}/api/streams`).then((x) => x.json());
                    const rec = (r?.T8420FAKE0001?.producers || []).flatMap((p) => p.receivers || []);
                    const a = rec.find((x) => x.codec?.codec_type === "audio") || {};
                    return { packets: a.packets ?? 0, bytes: a.bytes ?? 0 };
                };
                await sleep(2000); // past the camera's burst
                const a0 = await audioRx();
                await sleep(4000);
                const a1 = await audioRx();
                console.log(`audio during the camera's pause: +${a1.packets - a0.packets} packets, +${a1.bytes - a0.bytes} bytes in 4 s`);
                if (a1.bytes - a0.bytes <= 0) throw new Error("audio track starves while the camera's sound pauses");
                const streams = await waitFor(async () => {
                    const r = await fetch(`http://127.0.0.1:${LIVE_PORT}/api/streams`).then((x) => x.json(), () => undefined);
                    const medias = r?.T8420FAKE0001?.producers?.flatMap((p) => p.medias || []) || [];
                    return medias.some((m) => m.includes("H264")) && medias.some((m) => m.includes("MPEG4-GENERIC")) ? medias : undefined;
                }, "go2rtc producer with H264 + AAC");
                console.log("go2rtc medias:", JSON.stringify(streams));
                // a keyframe per second at 3 fps (GOP 3); the timeout reports a failure instead of hanging until mocha gives up
                const frame = Buffer.from(
                    await (
                        await fetch(`http://127.0.0.1:${LIVE_PORT}/api/frame.jpeg?src=T8420FAKE0001`, { signal: AbortSignal.timeout(15_000) })
                    ).arrayBuffer(),
                );
                if (frame[0] !== 0xff || frame[1] !== 0xd8 || frame.length < 1000) throw new Error(`frame.jpeg: ${frame.length} bytes`);

                await harness.states.setStateAsync(`${P}.livestream.stop`, { val: true, ack: false });
                await waitFor(async () => (await st(`${P}.livestream.active`))?.val === false, "livestream stopped");
                if ((await st(`${P}.livestream.url`)).val !== "") throw new Error("url not cleared after stop");
                await waitFor(() => sent().some((e) => e.type === "liveStop"), "camera consumer released");

                // a clip without a running stream: one is started for it and ends with it
                await harness.states.setStateAsync(`${P}.clip.record`, { val: true, ack: false });
                await waitFor(async () => (await st(`${P}.clip.updated`))?.val, "clip recorded", 30_000);
                const clip = fs.readFileSync((await st(`${P}.clip.path`)).val);
                if (clip.toString("latin1", 4, 8) !== "ftyp" || clip.length < 5000) throw new Error(`clip: ${clip.length} bytes`);
                if ((await st(`${P}.clip.url`)).val !== "/files/eufy-next.0/T8420FAKE0001/clip.mp4") throw new Error("clip url");
                await waitFor(async () => (await st(`${P}.livestream.active`))?.val === false, "stream ended with the clip");
                if ((await st(`${P}.clip.error`)).val !== "") throw new Error("clip error not empty");

                // a stream that stalls is opened again, and the maximum duration (30 s in this test) covers both parts
                const t0 = Date.now();
                await harness.states.setStateAsync(`${P}.livestream.start`, { val: true, ack: false });
                await waitFor(async () => (await st(`${P}.livestream.active`))?.val === true, "second livestream", 30_000);
                fs.writeFileSync(stall, "");
                await waitFor(async () => (await st(`${P}.livestream.active`))?.val === false, "stalled stream noticed", 10_000);
                await waitFor(async () => (await st(`${P}.livestream.active`))?.val === true, "stalled stream opened again", 20_000);
                await waitFor(async () => (await st(`${P}.livestream.active`))?.val === false, "stop at maximum duration", 30_000);
                const took = Date.now() - t0;
                if (took < 29_000) throw new Error(`stopped too early (${took} ms)`);
                if (sent().filter((e) => e.type === "liveStop").length !== 4) throw new Error("not every consumer was released");

                // the fixed address: a player that opens it starts the camera, and the stream ends after it has left
                const active = async () => (await st(`${P}.livestream.active`))?.val;
                const starts = () => sent().filter((e) => e.type === "liveStart").length;
                if ((await st(`${P}.livestream.fixedUrl`)).val !== `http://127.0.0.1:${LIVE_PORT}/stream.html?src=T8420FAKE0001_live`) {
                    throw new Error("fixedUrl");
                }
                /** A player: receives the stream until `close`. */
                const openPlayer = async () => {
                    const abort = new AbortController();
                    const res = await fetch(`http://127.0.0.1:${LIVE_PORT}/api/stream.mp4?src=T8420FAKE0001_live`, { signal: abort.signal });
                    if (!res.ok) throw new Error(`fixed address: HTTP ${res.status} ${await res.text()}`);
                    const player = { bytes: 0, close: () => abort.abort() };
                    void (async () => {
                        for await (const chunk of res.body) player.bytes += chunk.length;
                    })().catch(() => undefined);
                    return player;
                };
                let n0 = starts();
                let player = await openPlayer();
                await waitFor(() => player.bytes > 5000, "pictures from the fixed address");
                await sleep(6000); // longer than liveIdleSec
                if ((await active()) !== true || starts() !== n0 + 1) throw new Error("stream did not stay open for the player");
                player.close();
                await waitFor(async () => (await active()) === false, "stream ended after the player had left");

                // stopped while the player stays open: go2rtc keeps asking, but the camera stays off
                player = await openPlayer();
                await waitFor(() => player.bytes > 0, "second player");
                n0 = starts();
                await harness.states.setStateAsync(`${P}.livestream.stop`, { val: true, ack: false });
                await waitFor(async () => (await active()) === false, "stop with an open player");
                await sleep(8000);
                if (starts() !== n0) throw new Error("an open player restarted the stopped stream");
                player.close();
                await sleep(1000);
                player = await openPlayer(); // opened again by the user
                await waitFor(() => starts() === n0 + 1 && player.bytes > 0, "stream for a reopened player");
                player.close();
                await waitFor(async () => (await active()) === false, "stream ended again");

                // doorbell without a readable thumbnail: the livestream starts on its own, a still from it takes the
                // picture's place, and the stream ends because nobody opens it
                for (const id of [`${P}.livestream.autoStart`, `${P}.snapshot.liveFallback`]) {
                    if ((await st(id))?.val !== false) throw new Error(`${id} is not off by default`);
                    await harness.states.setStateAsync(id, { val: true, ack: false });
                    await waitFor(async () => (await st(id))?.ack === true, `${id} acknowledged`);
                }
                const folder = "/zx/hdd_data0/Camera00/202701/20270101120000/";
                fs.writeFileSync(`${event}.tmp`, JSON.stringify({ eventName: "doorbellPress", noThumb: true, file_path: `${folder}20270101120000.zxvideo` }));
                fs.renameSync(`${event}.tmp`, event);
                await waitFor(async () => (await active()) === true, "livestream started by the doorbell", 30_000);
                const recent = async () => JSON.parse(String((await st("eufy-next.0.info.recentEvents")).val));
                const ring = await waitFor(async () => (await recent()).find((e) => e.event === "doorbellPress" && e.image), "still in the event list", 20_000);
                if (!/^\/files\/eufy-next\.0\/T8420FAKE0001\/events\/\d+-doorbellPress\.jpg$/.test(ring.image)) throw new Error(ring.image);
                if (!(await recent()).some((e) => e.event === "motion" && e.image)) throw new Error("motion without its thumbnail");
                await waitFor(async () => (await active()) === false, "stream without a viewer ended", 20_000);

                // the camera's own recording of that event
                await harness.states.setStateAsync(`${P}.recording.load`, { val: true, ack: false });
                await waitFor(async () => (await st(`${P}.recording.updated`))?.val, "recording loaded");
                const asked = sent().find((e) => e.type === "recording");
                if (asked.recording !== "20270101120000" || asked.storagePath !== `${folder}20270101120000.zxvideo`) throw new Error(JSON.stringify(asked));
                const rec = fs.readFileSync((await st(`${P}.recording.path`)).val);
                if (rec.toString("latin1", 4, 8) !== "ftyp" || rec.length < 5000) throw new Error(`recording: ${rec.length} bytes`);

                // an announcement on the camera's speaker; a missing file is refused without opening it
                await harness.states.setStateAsync(`${P}.speaker.play`, { val: path.join(os.tmpdir(), "missing.mp3"), ack: false });
                await waitFor(async () => String((await st(`${P}.speaker.error`))?.val).includes("neither an existing file"), "missing sound reported");
                if (sent().some((e) => e.type === "talkStop")) throw new Error("speaker opened for a missing file");
                await waitFor(async () => (await st(`${P}.speaker.playing`))?.val === false, "speaker free");
                await harness.states.setStateAsync(`${P}.speaker.play`, { val: aac, ack: false });
                await waitFor(() => sent().some((e) => e.type === "talk" && e.adts && e.bytes > 5000), "sound on the speaker");
                await waitFor(() => sent().some((e) => e.type === "talkStop"), "speaker closed");
                if ((await st(`${P}.speaker.error`)).val !== "") throw new Error("speaker.error not empty");

                // a browser's microphone on the camera's speaker: go2rtc's source, run here with a tone instead of a voice
                if (!String((await st(`${P}.speaker.talkUrl`)).val).includes("src=T8420FAKE0001_talk&media=microphone")) throw new Error("talkUrl");
                const go2rtc = JSON.parse(fs.readFileSync(path.join(harness["testDir"], "iobroker-data", "eufy-next.0", "go2rtc.json"), "utf-8"));
                const [, script, address] = /^exec:"[^"]+" "([^"]+)" ([^#]+)#backchannel=1/.exec(go2rtc.streams.T8420FAKE0001_talk[0]);
                const talks = () => sent().filter((e) => e.type === "talk").length;
                const talked = talks();
                const { spawn } = require("node:child_process");
                const voice = spawn(ffmpeg, ["-loglevel", "error", "-re", "-f", "lavfi", "-i", "sine=sample_rate=16000", "-t", "3", "-f", "s16le", "-ac", "1", "pipe:1"]);
                const source = spawn(process.execPath, [script, address], { stdio: ["pipe", "inherit", "inherit"] });
                const ended = new Promise((resolve) => source.on("exit", resolve));
                voice.stdout.pipe(source.stdin);
                await waitFor(async () => (await st(`${P}.speaker.playing`))?.val === true, "conversation");
                await ended;
                await waitFor(() => talks() === talked + 1, "microphone on the speaker");
                const heard = sent().filter((e) => e.type === "talk").pop();
                if (!heard.adts || heard.bytes < 4000) throw new Error(JSON.stringify(heard));
                await waitFor(async () => (await st(`${P}.speaker.playing`))?.val === false, "conversation over");
                if ((await st(`${P}.speaker.error`)).val !== "") throw new Error("speaker.error after the conversation");

                // rings of a doorbell on a HomeBase 3: one it recorded, whose picture is only there, and one it did not
                const send = (e) => {
                    fs.writeFileSync(`${event}.tmp`, JSON.stringify({ deviceSn: "T8410FAKE0002", eventName: "doorbellPress", noThumb: true, pic_filepath: "", ...e }));
                    fs.renameSync(`${event}.tmp`, event);
                };
                const load = () => harness.states.setStateAsync(`${UNDESCRIBED}.recording.load`, { val: true, ack: false });
                const ringFolder = "/zx/emmcdata/Camera00/202701/20270101134357/";
                send({ file_path: `${ringFolder}20270101134357.zxvideo` });
                await waitFor(async () => (await st(`${UNDESCRIBED}.snapshot.updated`))?.val, "picture from the HomeBase", 20_000);
                const read = sent().find((e) => e.type === "stationImage");
                if (read.stationSn !== "T8030FAKE0009" || read.file !== `${ringFolder}snapshort.jpg`) throw new Error(JSON.stringify(read));
                await load();
                await waitFor(async () => (await st(`${UNDESCRIBED}.recording.updated`))?.val, "recording of the ring loaded");
                const loaded = sent().filter((e) => e.type === "recording").length;
                const rungAt = (await st(`${UNDESCRIBED}.events.doorbellPress.lastTriggered`)).val;
                send({ file_path: "" });
                await waitFor(async () => (await st(`${UNDESCRIBED}.events.doorbellPress.lastTriggered`)).val > rungAt, "second ring");
                await load();
                await waitFor(async () => String((await st(`${UNDESCRIBED}.recording.error`))?.val).includes("did not record it"), "missing recording reported");
                if (sent().filter((e) => e.type === "recording").length !== loaded) throw new Error("older recording loaded");

                // a face the HomeBase 3 recognised, and one it did not
                const person = (id) => st(`${UNDESCRIBED}.events.personDetected.${id}`);
                send({ eventName: "personDetected", person_id: 7, nick_name: "Alex" });
                await waitFor(async () => (await person("personName"))?.val === "Alex", "name of the person");
                if ((await person("personId")).val !== 7) throw new Error("personId");
                send({ eventName: "personDetected", person_id: 0, nick_name: "Front door" });
                await waitFor(async () => (await person("personName"))?.val === "", "unknown person");

                // started again right after its end, a stream can end with the old one's battery budget: a new one follows
                const run = (id) => harness.states.setStateAsync(`${P}.livestream.${id}`, { val: true, ack: false });
                await run("start");
                await waitFor(async () => (await active()) === true, "livestream before the restart", 30_000);
                await run("stop");
                await waitFor(async () => (await active()) === false, "livestream stopped");
                await run("start");
                await waitFor(async () => (await active()) === true, "livestream taken over", 30_000);
                const n1 = starts();
                fs.writeFileSync(stall, "stop");
                await waitFor(() => starts() === n1 + 1, "new livestream after the one taken over");
                await waitFor(async () => (await active()) === true, "new livestream playable", 30_000);
                await run("stop");
                await waitFor(async () => (await active()) === false, "new livestream stopped");
            });
        });
    },
});
