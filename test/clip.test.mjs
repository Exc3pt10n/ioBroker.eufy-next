// Unit tests for clips: a real ffmpeg copies a test video (no camera, no go2rtc).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const C = require("../build/lib/clip.js");
const ffmpeg = require("ffmpeg-static");

test("clipArgs copies the stream and names H.265 as Apple players expect it", () => {
    const o = { seconds: 10 };
    assert.ok(!C.clipArgs({ ...o, codec: "h264" }, "in", "out").includes("hvc1"));
    const a = C.clipArgs({ ...o, codec: "h265" }, "in", "out");
    assert.equal(a[a.indexOf("-tag:v") + 1], "hvc1");
    assert.equal(a[a.indexOf("-c") + 1], "copy");
    assert.equal(a[a.indexOf("-t") + 1], "10");
});

test("a clip is received from a running stream and replaces the last one only when it is complete", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "eufy-clip-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    // fragmented like go2rtc's stream, one picture per fragment
    const source = path.join(dir, "source.mp4");
    execFileSync(ffmpeg, ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=160x120:rate=5", "-t", "3", "-c:v", "libx264",
        "-movflags", "frag_every_frame+empty_moov+default_base_moof", source]);
    const data = readFileSync(source);
    const server = createServer((req, res) => {
        if (req.url === "/none") return res.writeHead(404).end();
        res.write(data);
        if (req.url === "/ends") return res.end();
        const more = setInterval(() => res.write(Buffer.from([0, 0, 0, 8, 0x66, 0x72, 0x65, 0x65])), 100); // "free" boxes
        res.on("close", () => clearInterval(more));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => server.close());
    const url = (p) => `http://127.0.0.1:${server.address().port}${p}`;
    const file = path.join(dir, "clip.mp4");
    const t0 = Date.now();
    await C.recordClip({ ffmpeg, source: url("/live"), file, seconds: 1, codec: "h264" });
    assert.ok(Date.now() - t0 >= 1400, "receives for the length of the clip");
    const clip = readFileSync(file);
    assert.equal(clip.toString("latin1", 4, 8), "ftyp");
    assert.ok(clip.indexOf("moov") < clip.indexOf("mdat"), "index at the start");
    await assert.rejects(C.recordClip({ ffmpeg, source: url("/none"), file, seconds: 1, codec: "h264" }), /HTTP 404/);
    assert.deepEqual(readFileSync(file), clip);
    await C.recordClip({ ffmpeg, source: url("/ends"), file, seconds: 60, codec: "h264" }); // the stream ended early
    assert.ok(readFileSync(file).length > clip.length);
    assert.deepEqual(readdirSync(dir).sort(), ["clip.mp4", "source.mp4"]);
});
