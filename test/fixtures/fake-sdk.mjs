/**
 * A stand-in for @mega-yfue/eufy-sdk with no network. The cloud is faked, but the device objects are the
 * REAL bound capability objects of the installed SDK (buildActions + describeCapabilities), so the adapter's
 * manifest walk, getters, setters and actions run against genuine SDK code. Commands the SDK would send are
 * appended to $FAKE_SDK_LOG for the test to inspect.
 */
import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Writable } from "node:stream";
import * as real from "@mega-yfue/eufy-sdk";
import { thingDescription } from "./things.mjs";

const LOG = process.env.FAKE_SDK_LOG;
const record = (entry) => LOG && appendFileSync(LOG, `${JSON.stringify(entry)}\n`);

export const { LoginStatus, normalizePushImage, isV1Image, decodeImageV1, getIdSuffix } = real;

export class FileSessionStore {
    constructor(path) {
        this.path = path;
    }
    load() {
        try {
            return JSON.parse(readFileSync(this.path, "utf-8"));
        } catch {
            return null;
        }
    }
    save(s) {
        writeFileSync(this.path, JSON.stringify(s));
    }
    clear() {}
}
export class FileFcmStore extends FileSessionStore {}

const SN = "T8420FAKE0001";
/** A camera for which the cloud returned no product description: its manifest is incomplete. */
const SN_UNDESCRIBED = "T8410FAKE0002";
/** The HomeBase that camera belongs to. */
const STATION = "T8030FAKE0009";
const CAPS = ["light", "battery", "lock", "arming", "camera", "ptz", "doorbell"];

/** Annex-B H.264 file → access units (the test encodes it with AUD NAL units as separators). */
function accessUnits(buf) {
    const out = [];
    let last = 0;
    for (let i = 4; i < buf.length - 4; i++) {
        if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1 && (buf[i + 4] & 0x1f) === 9) {
            out.push(buf.subarray(last, i));
            last = i;
        }
    }
    out.push(buf.subarray(last));
    return out.filter((u) => u.length);
}
function isIdr(u) {
    for (let i = 0; i < u.length - 4; i++) if (u[i] === 0 && u[i + 1] === 0 && u[i + 2] === 1 && (u[i + 3] & 0x1f) === 5) return true;
    return false;
}
function adtsFrames(buf) {
    const out = [];
    for (let i = 0; i + 7 < buf.length; ) {
        const len = ((buf[i + 3] & 3) << 11) | (buf[i + 4] << 3) | (buf[i + 5] >> 5);
        out.push(buf.subarray(i, i + len));
        i += len;
    }
    return out;
}

/** A live consumer that plays the test's H.264 + AAC files in real time, looping. */
class FakeLive extends EventEmitter {
    constructor() {
        super();
        const v = process.env.FAKE_SDK_H264 && existsSync(process.env.FAKE_SDK_H264) ? accessUnits(readFileSync(process.env.FAKE_SDK_H264)) : [];
        const a = process.env.FAKE_SDK_AAC && existsSync(process.env.FAKE_SDK_AAC) ? adtsFrames(readFileSync(process.env.FAKE_SDK_AAC)) : [];
        let vi = 0;
        let ai = 0;
        this.timers = [
            v.length && setInterval(() => {
                // the camera goes silent without closing the stream, once, when the test asks for it
                if (process.env.FAKE_SDK_STALL && existsSync(process.env.FAKE_SDK_STALL)) {
                    const how = readFileSync(process.env.FAKE_SDK_STALL, "utf-8");
                    rmSync(process.env.FAKE_SDK_STALL);
                    if (how === "stop") {
                        // the SDK ends the stream, as when its battery budget has run out
                        this.stop();
                        this.emit("stop");
                        return;
                    }
                    this.stalled = true;
                }
                if (this.stalled) return;
                const u = v[vi++ % v.length];
                this.emit("video", { keyframe: isIdr(u), codec: "h264", width: 320, height: 240, data: u });
            }, 1000 / (Number(process.env.FAKE_SDK_FPS) || 15)),
            a.length &&
                setInterval(() => {
                    // FAKE_SDK_AUDIO=sparse: like the outdoor battery cameras, a short burst of sound and then a pause
                    // (here: the pause never ends, so any audio afterwards can only be the adapter's silence)
                    const n = ai++;
                    if (process.env.FAKE_SDK_AUDIO !== "sparse" || n < 20) {
                        this.emit("audio", { codec: "aac-lc", data: a[n % a.length] });
                    }
                }, 64),
        ].filter(Boolean);
        record({ type: "liveStart" });
    }
    pause() {}
    resume() {}
    stop() {
        if (!this.timers.length) return;
        this.timers.forEach(clearInterval);
        this.timers = [];
        record({ type: "liveStop" });
    }
}

/** What the camera would play on its speaker: counts the ADTS bytes and reports the end like the SDK. */
class FakeTalkback extends EventEmitter {
    codec = "aac-lc";
    channels = 1;
    writable() {
        const chunks = [];
        return new Writable({
            write: (c, _e, cb) => (chunks.push(c), cb()),
            final: (cb) => {
                const data = Buffer.concat(chunks);
                record({ type: "talk", bytes: data.length, adts: data[0] === 0xff && (data[1] & 0xf0) === 0xf0 });
                setTimeout(() => this.emit("finished"), 100);
                cb();
            },
        });
    }
    async stop() {
        record({ type: "talkStop" });
        this.emit("stop");
    }
}

/** Set by an event the test sends with `noThumb`: the SDK then has no thumbnail for it. */
let noThumb = false;
let liveFailures = 0;
let ptzClosed = false;

function makeDevice(client, sn = SN) {
    const model = sn.slice(0, 5);
    const things = sn === SN ? thingDescription(model) : undefined;
    if (things) things.actions.set_picture_zoom = {}; // the evidence for ptz.zoom
    const modules = CAPS.map((c) => real.CAPABILITY_MODULES[c] ?? Object.values(real.CAPABILITY_MODULES).find((m) => m.capability === c));
    const params = new Set(modules.flatMap((m) => m.properties.flatMap((p) => [p.paramType, ...(p.readAliases?.map((a) => a.paramType) ?? [])])));
    const values = new Map([
        ["light", false],
        ["brightness", 40],
        ["battery", 87],
        ["armingMode", 1],
        ["locked", true],
    ]);
    params.add(1241); // the camera reports a speaker
    const ctx = { channel: 0, codec: "camera", paramIds: params, capabilities: new Set(CAPS), model, serial: sn, things };
    const sink = {
        dispatch: async (cmd) => {
            // the connection closes under the first "go to preset": the adapter sends it once more
            if (cmd.param === 6035 && !ptzClosed) {
                ptzClosed = true;
                throw new Error("rtc data channel closed");
            }
            record({ type: "command", cmd });
        },
    };
    const media = {
        // the first two starts are refused, as battery cameras do now and then: the adapter tries again
        live: async () => {
            if (liveFailures++ >= 2) return new FakeLive();
            record({ type: "liveFailed" });
            const c = new EventEmitter();
            c.stop = c.pause = c.resume = () => {};
            setTimeout(() => c.emit("error", new Error("start not answered")), 100);
            return c;
        },
        // as the SDK: the live frame comes with its size (snapshotStored answers with the bare JPEG)
        talkback: async () => new FakeTalkback(),
        downloadRecording: async ({ recording, storagePath }) => {
            record({ type: "recording", recording, storagePath });
            return {
                video: readFileSync(process.env.FAKE_SDK_H264),
                audio: readFileSync(process.env.FAKE_SDK_AAC),
                codec: "h264",
                frames: 60,
                missingFrames: 0,
                durationMs: 4000,
                fps: 15,
            };
        },
        snapshotLive: async () => ({ jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]), width: 1920, height: 1080 }),
    };
    const bound = real.buildActions(CAPS, {
        ctx,
        sink,
        media,
        read: (name) => (values.has(name) ? { value: values.get(name) } : undefined),
    });
    // The stored push thumbnail lives in the client's image cache, which this fake does not have.
    Object.defineProperty(bound.camera, "snapshotStored", {
        value: async () => {
            if (noThumb) throw Object.assign(new Error("No stored snapshot is available"), { reason: "invalid-image" });
            return Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
        },
    });
    const dev = {
        sn,
        describe: () => ({
            sn,
            name: sn === SN ? "Fake Garage" : "Fake Indoor",
            model,
            modelName: model,
            codec: "camera",
            source: "category",
            bound: true,
            capabilities: CAPS,
            details: real.describeCapabilities(bound, ctx),
        }),
        // test helper: change a value as if the device reported it
        _report(property, value) {
            values.set(property, value);
            client.emit("propertyChanged", { deviceSn: sn, property, value });
        },
    };
    for (const [k, v] of Object.entries(bound)) dev[k] = () => v;
    return dev;
}

export class EufyMega extends EventEmitter {
    constructor(opts) {
        super();
        this.opts = opts;
        record({ type: "construct", countryCode: opts.countryCode, openudid: !!opts.openudid });
    }
    async login(opts = {}) {
        record({ type: "login", messageType: opts.messageType });
        if (this.opts.store.load()) return { status: "ok", session: {} };
        return { status: "2fa", method: "email" };
    }
    async solveCaptcha() {
        return { status: "2fa", method: "email" };
    }
    async submitVerifyCode(code) {
        record({ type: "verifyCode", code });
        if (code !== "123456") return { status: "2fa", method: "email" };
        // the real client keeps the product descriptions it fetched in the session
        this.opts.store.save({ ok: true, things: [{ profile: { product_code: "T8420" } }] });
        return { status: "ok", session: {} };
    }
    async getDevices() {
        return [
            { sn: SN, name: "Fake Garage", model: "T8420", category: "eufy_security", stationSn: SN },
            { sn: SN_UNDESCRIBED, name: "Fake Indoor", model: "T8410", category: "eufy_security", stationSn: STATION },
        ];
    }
    async getDevice(sn) {
        if (sn === SN_UNDESCRIBED) return makeDevice(this, sn);
        if (sn !== SN) throw new Error("unknown");
        this.dev ??= makeDevice(this);
        setTimeout(() => {
            this.emit("p2pConnect", SN);
            this.dev._report("battery", 55);
            const motion = { deviceSn: SN, eventType: 3101, thumbnailUrl: "https://example.invalid/t.jpg" };
            // further events come from the test, as JSON in a file
            const file = process.env.FAKE_SDK_EVENT;
            setInterval(() => {
                if (!file || !existsSync(file)) return;
                const e = JSON.parse(readFileSync(file, "utf-8"));
                rmSync(file);
                noThumb = !!e.noThumb;
                this.emit("event", { deviceSn: SN, ...e });
            }, 200);
            this.emit("motion", motion);
            this.emit("event", { ...motion, eventName: "motion" });
        }, 1500);
        return this.dev;
    }
    deviceState(sn) {
        return { sn, stationSn: sn, lastSeenMs: 1_700_000_000_000 };
    }
    async readStationImage(stationSn, file) {
        record({ type: "stationImage", stationSn, file });
        return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]);
    }
    async reboot(sn) {
        record({ type: "reboot", sn });
    }
    async setProperty(sn, name, value) {
        record({ type: "setProperty", sn, name, value });
    }
    async disconnect() {}
    clearSession() {}
}
