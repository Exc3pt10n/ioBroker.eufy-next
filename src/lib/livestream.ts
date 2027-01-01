/**
 * Camera livestreams for players: go2rtc serves the stream (web player, MSE/HLS/WebRTC, RTSP) and ffmpeg pushes
 * the camera's elementary streams into it — on request only, and for a bounded time, because a battery camera
 * drains while it streams.
 *
 *   camera.live() ──video/audio frames──▶ ffmpeg (copy) ──RTSP push──▶ go2rtc ──▶ browser / vis / NVR
 *
 * go2rtc is started lazily on the first stream; the adapter ends it again when no stream has run for a while.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { clearTimeout as nodeClearTimeout, setTimeout as nodeSetTimeout } from 'node:timers';
import type { Writable } from 'node:stream';
import { fixedStream, talkStream } from './on-demand';

export interface LiveLogger {
    debug: (msg: string) => void;
    info: (msg: string) => void;
    warn: (msg: string) => void;
}

/** Timer functions; the adapter passes its own so js-controller clears them on unload. */
export interface TimerApi {
    set: (fn: () => void, ms: number) => unknown;
    clear: (handle: unknown) => void;
}

/**
 * Node's own timers — for use outside an adapter (tests) and while the adapter unloads, when it refuses new timers
 * but stopping ffmpeg/go2rtc still needs a kill timeout.
 */
export const nodeTimers: TimerApi = {
    set: (fn, ms) => nodeSetTimeout(fn, ms),
    clear: handle => nodeClearTimeout(handle as NodeJS.Timeout),
};

export interface Go2rtcOptions {
    /** Provides the path of the go2rtc program; asked at every start, may download it first. */
    binary: () => Promise<string>;
    ffmpeg: string;
    apiPort: number;
    rtspPort: number;
    webrtcPort: number;
    /** Host the player is reached under (also announced as WebRTC candidate). */
    hostname: string;
    /** Local address go2rtc listens on (player, RTSP, WebRTC); empty, `0.0.0.0` or `::` = all interfaces. */
    bind?: string;
    rtspUsername?: string;
    rtspPassword?: string;
    /** Serve the player over HTTPS on `apiPort`; the adapter itself then talks to go2rtc on loopback. */
    https?: { cert: string; key: string };
    /**
     * Where to write the go2rtc configuration (mode 0600). It holds the RTSP password and the TLS key, which must
     * not appear on a command line visible to other local users. Without it the configuration is passed inline.
     */
    configFile?: string;
    /** go2rtc's source for a second stream per camera that starts the camera's stream when a player opens it. */
    onDemandSource?: (stream: string) => string;
    /** go2rtc sources that take a browser's microphone for a camera's speaker; absent when that is off. */
    talkSources?: (stream: string) => string[];
    timers?: TimerApi;
}

/** Port the adapter reaches go2rtc's API on: `apiPort`, or the loopback-only port next to it under HTTPS. */
export function internalApiPort(o: Go2rtcOptions): number {
    return o.https ? o.apiPort + 1 : o.apiPort;
}

function bindsAll(bind: string | undefined): boolean {
    const b = bind?.trim() ?? '';
    return b === '' || b === '0.0.0.0' || b === '::';
}

function hostPart(address: string): string {
    return address.includes(':') ? `[${address}]` : address;
}

/** go2rtc `listen` value for a port on the configured bind address. */
export function listenAddress(o: Go2rtcOptions, port: number): string {
    return bindsAll(o.bind) ? `:${port}` : `${hostPart(o.bind!.trim())}:${port}`;
}

/** Address the adapter and ffmpeg use to reach go2rtc: loopback, unless go2rtc listens on one address only. */
export function localHost(o: Go2rtcOptions): string {
    return bindsAll(o.bind) ? '127.0.0.1' : hostPart(o.bind!.trim());
}

/** A port go2rtc listens on, in the payload format of js-controller's used-resources registry. */
export interface UsedPort {
    type: 'tcpPort' | 'udpPort';
    data: { port: number; bind?: string };
}

/** Every port the go2rtc configuration of {@link go2rtcConfig} listens on. */
export function usedPorts(o: Go2rtcOptions): UsedPort[] {
    const bind = bindsAll(o.bind) ? undefined : o.bind!.trim();
    const on = (type: UsedPort['type'], port: number, address = bind): UsedPort => ({
        type,
        data: address ? { port, bind: address } : { port },
    });
    const ports = [on('tcpPort', o.apiPort), on('tcpPort', o.rtspPort), on('tcpPort', o.webrtcPort)];
    // WebRTC media also runs over UDP on the same port
    ports.push(on('udpPort', o.webrtcPort));
    if (o.https) {
        ports.push(on('tcpPort', internalApiPort(o), '127.0.0.1'));
    }
    return ports;
}

/** The go2rtc configuration (passed as inline JSON via `-config`). */
export function go2rtcConfig(o: Go2rtcOptions, streams: readonly string[]): Record<string, unknown> {
    const rtsp: Record<string, unknown> = { listen: listenAddress(o, o.rtspPort) };
    if (o.rtspUsername) {
        rtsp.username = o.rtspUsername;
        rtsp.password = o.rtspPassword ?? '';
    }
    return {
        api: o.https
            ? {
                  listen: `127.0.0.1:${internalApiPort(o)}`,
                  tls_listen: listenAddress(o, o.apiPort),
                  tls_cert: o.https.cert,
                  tls_key: o.https.key,
              }
            : { listen: listenAddress(o, o.apiPort) },
        rtsp,
        webrtc: {
            listen: listenAddress(o, o.webrtcPort),
            candidates: [`${o.hostname}:${o.webrtcPort}`, `stun:${o.webrtcPort}`],
        },
        ffmpeg: { bin: o.ffmpeg },
        log: { level: 'warn' },
        // A stream with no source accepts an incoming RTSP push under its name.
        streams: Object.fromEntries(
            streams.flatMap(s => [
                [s, null],
                ...(o.onDemandSource ? [[fixedStream(s), o.onDemandSource(s)] as const] : []),
                ...(o.talkSources ? [[talkStream(s), o.talkSources(s)] as const] : []),
            ]),
        ),
    };
}

/** Where ffmpeg pushes to — go2rtc's own RTSP server, on loopback unless it listens on one address only. */
export function pushUrl(o: Go2rtcOptions, stream: string): string {
    const auth = o.rtspUsername
        ? `${encodeURIComponent(o.rtspUsername)}:${encodeURIComponent(o.rtspPassword ?? '')}@`
        : '';
    return `rtsp://${auth}${localHost(o)}:${o.rtspPort}/${encodeURIComponent(stream)}`;
}

/** The page that sends the browser's microphone to a camera. Browsers only allow it over HTTPS (or on localhost). */
export function talkUrl(o: Go2rtcOptions, stream: string): string {
    const src = encodeURIComponent(talkStream(stream));
    return `${o.https ? 'https' : 'http'}://${o.hostname}:${o.apiPort}/webrtc.html?src=${src}&media=microphone`;
}

/** The URLs a player uses. */
export function playerUrls(o: Go2rtcOptions, stream: string): { url: string; rtsp: string } {
    const src = encodeURIComponent(stream);
    return {
        url: `${o.https ? 'https' : 'http'}://${o.hostname}:${o.apiPort}/stream.html?src=${src}`,
        rtsp: `rtsp://${o.hostname}:${o.rtspPort}/${src}`,
    };
}

export type AudioInput = 'aac-lc' | 'g711a' | undefined;

/**
 * ffmpeg arguments: Annex-B video on stdin, optional audio on fd 3, pushed to go2rtc. Video is never re-encoded;
 * audio (AAC-LC or G.711 A-law) becomes AAC, which MSE/HLS players play.
 */
export function ffmpegArgs(videoCodec: 'h264' | 'h265', audio: AudioInput, target: string): string[] {
    const args = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-fflags',
        '+genpts+nobuffer',
        // The stream starts at a keyframe with its parameter sets, so a short analysis is enough; the default
        // (5 s / 5 MB) delays the push into go2rtc by several seconds on low-frame-rate battery cameras.
        '-probesize',
        '65536',
        '-analyzeduration',
        '500000',
        '-use_wallclock_as_timestamps',
        '1',
        '-f',
        videoCodec === 'h265' ? 'hevc' : 'h264',
        '-i',
        'pipe:0',
    ];
    if (audio === 'aac-lc') {
        args.push('-use_wallclock_as_timestamps', '1', '-f', 'aac', '-i', 'pipe:3');
    } else if (audio === 'g711a') {
        args.push('-use_wallclock_as_timestamps', '1', '-f', 'alaw', '-ar', '16000', '-ac', '1', '-i', 'pipe:3');
    }
    args.push('-map', '0:v:0', '-c:v', 'copy');
    if (audio) {
        // Re-encoded rather than copied: the RTSP muxer needs the AAC config when it writes its header, which a raw
        // ADTS input only reveals after the first packet. 16 kHz mono costs next to nothing to encode.
        args.push('-map', '1:a:0', '-c:a', 'aac', '-b:a', '32k');
    }
    args.push('-f', 'rtsp', '-rtsp_transport', 'tcp', target);
    return args;
}

/** Silent AAC-LC mono access unit (raw data block): the same four bytes at every sample rate. */
const AAC_SILENT_MONO = Buffer.from([0x01, 0x18, 0x20, 0x07]);

/**
 * A silent ADTS frame matching the camera's own ADTS header (profile, sample rate, channels), or undefined when the
 * header is not mono AAC-LC — the only layout the silent block above is valid for.
 */
export function silentAdtsFrame(cameraFrame: Buffer): Buffer | undefined {
    if (cameraFrame.length < 7 || cameraFrame[0] !== 0xff || (cameraFrame[1] & 0xf0) !== 0xf0) {
        return undefined;
    }
    const objectType = (cameraFrame[2] >> 6) + 1; // 2 = AAC-LC
    const channels = ((cameraFrame[2] & 0x01) << 2) | (cameraFrame[3] >> 6);
    if (objectType !== 2 || channels !== 1) {
        return undefined;
    }
    const length = 7 + AAC_SILENT_MONO.length;
    const header = Buffer.from([
        0xff,
        0xf1, // MPEG-4, no CRC
        cameraFrame[2], // profile, sample rate index, private bit, channel config (high bit)
        (cameraFrame[3] & 0xc0) | (length >> 11),
        (length >> 3) & 0xff,
        ((length & 0x07) << 5) | 0x1f,
        0xfc,
    ]);
    return Buffer.concat([header, AAC_SILENT_MONO]);
}

/** Duration of one camera audio frame in ms: 1024 samples at the ADTS sample rate (AAC), 64 ms otherwise. */
export function audioFrameMs(cameraFrame: Buffer | undefined): number {
    const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
    if (cameraFrame && cameraFrame.length >= 3 && cameraFrame[0] === 0xff) {
        const rate = rates[(cameraFrame[2] >> 2) & 0x0f];
        if (rate) {
            return (1024 / rate) * 1000;
        }
    }
    return 64;
}

/** First non-internal IPv4 address of this host — the default hostname for player URLs. */
export function detectHostname(): string {
    for (const list of Object.values(networkInterfaces())) {
        for (const a of list ?? []) {
            if (a.family === 'IPv4' && !a.internal) {
                return a.address;
            }
        }
    }
    return '127.0.0.1';
}

/** The go2rtc child process. */
export class Go2rtcServer {
    private proc?: ChildProcess;
    private starting?: Promise<void>;
    private stopping?: Promise<void>;
    /** Streams go2rtc accepts pushes for. go2rtc only takes a push for a stream that was configured at its start. */
    private readonly streams = new Set<string>();
    private configured = new Set<string>();

    public constructor(
        private readonly opts: Go2rtcOptions,
        private readonly log: LiveLogger,
    ) {}

    private get timers(): TimerApi {
        return this.opts.timers ?? nodeTimers;
    }

    /** Pictures the adapter is taking right now. */
    private ownFrames = 0;

    public get running(): boolean {
        return !!this.proc && this.proc.exitCode === null;
    }

    /** Announce a stream before go2rtc starts, so a later start needs no restart. */
    public register(stream: string): void {
        this.streams.add(stream);
    }

    /** Make sure go2rtc runs and knows every registered stream. */
    public async ensureAll(): Promise<void> {
        const missing = [...this.streams].find(s => !this.running || !this.configured.has(s));
        if (missing !== undefined) {
            await this.ensure(missing);
        }
    }

    /** Make sure go2rtc runs and accepts a push for `stream`. */
    public async ensure(stream: string): Promise<void> {
        this.streams.add(stream);
        // a new process cannot listen before the old one has released the ports
        await this.stopping;
        if (this.starting) {
            await this.starting;
        }
        if (this.running && this.configured.has(stream)) {
            return;
        }
        if (this.running) {
            this.log.info(`Restarting go2rtc to add stream ${stream}`);
            await this.stop();
        }
        this.starting ??= this.start().finally(() => (this.starting = undefined));
        await this.starting;
    }

    private async start(): Promise<void> {
        const binary = await this.opts.binary();
        this.configured = new Set(this.streams);
        const json = JSON.stringify(go2rtcConfig(this.opts, [...this.configured]));
        let config = json;
        if (this.opts.configFile) {
            writeFileSync(this.opts.configFile, json, { mode: 0o600 });
            config = this.opts.configFile;
        }
        this.log.info(
            `Starting go2rtc (player port ${this.opts.apiPort}${this.opts.https ? ' HTTPS' : ''}, RTSP ${this.opts.rtspPort})`,
        );
        const proc = spawn(binary, ['-config', config], { stdio: ['ignore', 'pipe', 'pipe'] });
        this.proc = proc;
        const onLine = (b: Buffer): void => {
            for (const line of b.toString().split('\n').filter(Boolean)) {
                this.log.debug(`[go2rtc] ${line}`);
            }
        };
        proc.stdout?.on('data', onLine);
        proc.stderr?.on('data', onLine);
        proc.on('exit', code => {
            if (this.proc === proc) {
                this.proc = undefined;
                this.log.warn(`go2rtc exited (code ${code ?? '?'})`);
            }
        });
        let spawnError: Error | undefined;
        proc.on('error', e => (spawnError = e));
        const deadline = Date.now() + 10_000;
        for (;;) {
            if (spawnError) {
                this.proc = undefined;
                throw new Error(`go2rtc failed to start: ${spawnError.message}`);
            }
            if (proc.exitCode !== null || proc.killed) {
                throw new Error('go2rtc exited during start — is the port free?');
            }
            const info = await this.api('/api').then(
                res => res.json() as Promise<{ version?: string }>,
                () => undefined,
            );
            if (info) {
                this.log.debug(`go2rtc ${info.version ?? '(unknown version)'} is running`);
                return;
            }
            if (Date.now() > deadline) {
                throw new Error('go2rtc did not answer within 10 s');
            }
            await new Promise<void>(r => this.timers.set(r, 200));
        }
    }

    private apiUrl(path: string): string {
        const host = this.opts.https ? '127.0.0.1' : localHost(this.opts);
        return `http://${host}:${internalApiPort(this.opts)}${path}`;
    }

    /** The stream as MP4, beginning with a keyframe, for programs on this host. */
    public mp4Url(stream: string): string {
        return this.apiUrl(`/api/stream.mp4?src=${encodeURIComponent(stream)}`);
    }

    /** Call go2rtc's API on loopback. */
    public async api(path: string, method = 'GET'): Promise<Response> {
        const res = await fetch(this.apiUrl(path), {
            method,
            signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) {
            throw new Error(`go2rtc ${method} ${path}: HTTP ${res.status}`);
        }
        return res;
    }

    /** Whether go2rtc has a producer with media for `stream`, i.e. the push actually arrived. */
    public async hasProducer(stream: string): Promise<boolean> {
        const all = (await (await this.api('/api/streams')).json()) as Record<
            string,
            { producers?: { medias?: unknown[] }[] | null } | undefined
        >;
        return !!all[stream]?.producers?.some(p => (p.medias?.length ?? 0) > 0);
    }

    /** A JPEG of the stream's current picture (go2rtc decodes it with ffmpeg). */
    public async frame(stream: string): Promise<Buffer> {
        this.ownFrames++;
        try {
            const res = await this.api(`/api/frame.jpeg?src=${encodeURIComponent(stream)}`);
            return Buffer.from(await res.arrayBuffer());
        } finally {
            this.ownFrames--;
        }
    }

    /** How many players have the stream open; undefined while the adapter itself takes a picture (it counts too). */
    public async viewers(stream: string): Promise<number | undefined> {
        if (this.ownFrames) {
            return undefined;
        }
        const all = (await (await this.api('/api/streams')).json()) as Record<
            string,
            { consumers?: unknown[] | null } | undefined
        >;
        return this.ownFrames ? undefined : (all[stream]?.consumers?.length ?? 0);
    }

    public async stop(): Promise<void> {
        const stopping = (this.stopping ?? Promise.resolve()).then(() => this.kill());
        this.stopping = stopping;
        await stopping;
        if (this.stopping === stopping) {
            this.stopping = undefined;
        }
    }

    private async kill(): Promise<void> {
        const proc = this.proc;
        this.proc = undefined;
        if (!proc || proc.exitCode !== null) {
            return;
        }
        await new Promise<void>(resolve => {
            const t = this.timers.set(() => {
                proc.kill('SIGKILL');
                resolve();
            }, 3000);
            proc.once('exit', () => {
                this.timers.clear(t);
                resolve();
            });
            proc.kill('SIGTERM');
        });
    }
}

/** The listener overloads of the SDK's `LiveStreamConsumer.on`, as one function type. */
type LiveOn = ((event: 'video', l: (f: { keyframe: boolean; codec: string; data: Buffer }) => void) => unknown) &
    ((event: 'audio', l: (f: { codec: string; data: Buffer }) => void) => unknown) &
    ((event: 'stop' | 'unacknowledged', l: () => void) => unknown) &
    ((event: 'error', l: (e: Error) => void) => unknown) &
    ((event: 'budget', l: (n: { graceMs: number; extend: (ms?: number) => void }) => void) => unknown);

/** Structural subset of the SDK's `LiveStreamConsumer`. */
export interface LiveConsumerLike {
    stop: () => void;
    pause?: () => void;
    resume?: () => void;
    on: LiveOn;
}

/** Why a stream ended that had no player (any more). */
export const UNWATCHED = 'nobody is watching any more';
/** Why a stream ended that the camera or the SDK closed. */
export const CAMERA_STOPPED = 'camera stopped the stream';
/** How much longer than the stream its battery budget lasts; more than the 8 s the SDK keeps a stream nobody uses. */
const BUDGET_MARGIN_MS = 20_000;

/** How often `ready` is asked. */
const READY_POLL_MS = 100;
/** How often the players of a stream are counted. */
const VIEWER_POLL_MS = 3000;

/** What a camera's sound looks like; learned once, it lets the next stream start without waiting for the sound. */
export interface AudioProfile {
    codec: 'aac-lc' | 'g711a';
    frameMs: number;
    silence: Buffer;
}

export interface LiveSessionOptions {
    stream: string;
    ffmpeg: string;
    target: string;
    /** Stop after this many ms (0 = never). */
    maxDurationMs: number;
    /** How long to wait for the camera's sound at most before ffmpeg starts; it starts at once when sound arrives. */
    audioProbeMs?: number;
    /**
     * Give up when no video keyframe arrives within this time. The default is longer than the SDK's own deadline
     * (25 s): when the SDK gives up, it ends the camera stream, so the next start gets a new one. After a stop from
     * here it would keep the stuck stream for another 8 s and hand it to the next start.
     */
    firstFrameTimeoutMs?: number;
    /**
     * Resolves true once the player side really has the stream (go2rtc reports a producer). Polled after ffmpeg
     * started; `onActive` waits for it, so a player opened on `onActive` never finds an empty stream.
     */
    ready?: () => Promise<boolean>;
    /** Give up when `ready` does not turn true within this time after ffmpeg started. */
    readyTimeoutMs?: number;
    /** End the stream when the camera sends no picture for this long (default 5 s). */
    stallMs?: number;
    /** End the stream this long after the last player left it (0 or absent = never). */
    idleMs?: number;
    /** End a stream that no player has opened this long after it became playable; undefined = do not. */
    unwatchedMs?: () => number | undefined;
    /** How many players have the stream open; undefined when that is not known at the moment. */
    viewers?: () => Promise<number | undefined>;
    /** The sound this camera sent in an earlier stream. */
    audioProfile?: AudioProfile;
    /** Called when the camera's sound is known and differs from `audioProfile`. */
    onAudioProfile?: (profile: AudioProfile | undefined) => void;
    /** Pass the camera's sound on (default true). Without it the stream is video only. */
    audio?: boolean;
    log: LiveLogger;
    timers?: TimerApi;
    /** Called once, when the stream is playable (after `ready`). */
    onActive: () => void;
    /**
     * Called once, whenever and however the session ends. `retryable`: the camera did not deliver, so another start
     * may succeed (not after a stop, an unsupported codec or a failure of ffmpeg/go2rtc on this host). `stalled`: the
     * stream was open, but no pictures came any more.
     */
    onEnded: (reason: string, retryable: boolean, stalled: boolean) => void;
}

/**
 * One camera stream: waits for the first keyframe, learns the audio codec, starts ffmpeg and feeds it until it
 * is stopped, the maximum duration passes, or anything in the chain ends.
 */
export class LiveSession {
    private ffmpeg?: ChildProcess;
    private videoIn?: Writable;
    private audioIn?: Writable;
    private ended = false;
    private started = false;
    private playable = false;
    private videoCodec?: 'h264' | 'h265';
    private audioCodec: AudioInput;
    private pending: { kind: 'v' | 'a'; data: Buffer }[] = [];
    private timerHandles: unknown[] = [];
    /** Silence written into gaps of the camera's sound (the browser player stalls while one track has no data). */
    private silence?: Buffer;
    private audioFrameMs = 64;
    private lastAudioAt = 0;
    private lastVideoAt = 0;
    private audioHeard = false;
    private audioTick?: unknown;
    private stallTick?: unknown;
    private viewerTick?: unknown;
    private stats = { video: 0, keyframes: 0, audio: 0, silence: 0, longestPauseMs: 0 };
    private readonly timers: TimerApi;
    private deadline = 0;

    public constructor(
        private readonly consumer: LiveConsumerLike,
        private readonly o: LiveSessionOptions,
    ) {
        this.timers = o.timers ?? nodeTimers;
        this.deadline = o.maxDurationMs > 0 ? Date.now() + o.maxDurationMs : 0;
        consumer.on('video', f => this.onVideo(f));
        consumer.on('audio', f => this.onAudio(f));
        consumer.on('stop', () => this.end(CAMERA_STOPPED, true));
        consumer.on('unacknowledged', () => this.end('camera did not acknowledge the stream start', true));
        consumer.on('error', e => this.end(`stream error: ${e.message}`, true));
        consumer.on('budget', n => {
            // Our own maximum ends the stream. The budget has to last longer than that: a start shortly afterwards
            // takes over the stream the SDK keeps for a moment, and would end with a budget that ran out meanwhile.
            n.extend(this.deadline ? Math.max(this.deadline - Date.now(), 0) + BUDGET_MARGIN_MS : undefined);
        });
        this.timerHandles.push(
            this.timers.set(() => {
                if (!this.started) {
                    this.end('no video keyframe from the camera', true);
                }
            }, o.firstFrameTimeoutMs ?? 27_000),
        );
        if (this.deadline) {
            this.timerHandles.push(this.timers.set(() => this.end('maximum duration reached'), o.maxDurationMs));
        }
    }

    public get active(): boolean {
        return this.playable && !this.ended;
    }

    public get codec(): 'h264' | 'h265' | undefined {
        return this.videoCodec;
    }

    private onVideo(f: { keyframe: boolean; codec: string; data: Buffer }): void {
        if (this.ended) {
            return;
        }
        if (!this.videoCodec) {
            if (!f.keyframe) {
                return; // begin at a decodable frame
            }
            if (f.codec !== 'h264' && f.codec !== 'h265') {
                this.end(`unsupported video codec ${f.codec}`);
                return;
            }
            this.videoCodec = f.codec;
            // ffmpeg's inputs are fixed once it runs, so wait for the sound first (`onAudio` ends the wait early)
            const known = this.o.audio === false ? undefined : this.o.audioProfile;
            if (known) {
                this.audioCodec = known.codec;
                this.audioFrameMs = known.frameMs;
                this.silence = known.silence;
            }
            const probeMs = known || this.o.audio === false ? 0 : (this.o.audioProbeMs ?? 1500);
            this.timerHandles.push(this.timers.set(() => this.startFfmpeg(), probeMs));
        }
        this.stats.video++;
        this.notePause();
        this.lastVideoAt = Date.now();
        if (f.keyframe) {
            this.stats.keyframes++;
        }
        this.write('v', f.data);
    }

    private onAudio(f: { codec: string; data: Buffer }): void {
        if (this.ended || !this.videoCodec) {
            return;
        }
        if (this.o.audio === false) {
            return;
        }
        if (!this.ffmpeg && this.audioCodec === undefined && (f.codec === 'aac-lc' || f.codec === 'g711a')) {
            this.audioCodec = f.codec;
            this.audioFrameMs = f.codec === 'aac-lc' ? audioFrameMs(f.data) : 64;
            // G.711 A-law silence is 0xD5; at the 16 kHz the pipeline assumes, 64 ms are 1024 bytes
            this.silence = f.codec === 'aac-lc' ? silentAdtsFrame(f.data) : Buffer.alloc(1024, 0xd5);
            if (!this.silence) {
                this.o.log.debug(
                    `[${this.o.stream}] camera audio is not mono AAC-LC — gaps are not filled with silence`,
                );
            }
        }
        if (!this.audioHeard && (f.codec === 'aac-lc' || f.codec === 'g711a')) {
            this.audioHeard = true;
            this.reportAudioProfile(f.codec, f.data);
        }
        if (f.codec === this.audioCodec) {
            this.stats.audio++;
            this.lastAudioAt = Date.now();
            this.write('a', f.data);
            this.startFfmpeg(); // no-op once it runs
        }
    }

    /** Tell the owner what this camera's sound looks like, when it did not know or knew something else. */
    private reportAudioProfile(codec: 'aac-lc' | 'g711a', data: Buffer): void {
        const known = this.o.audioProfile;
        const silence = codec === 'aac-lc' ? silentAdtsFrame(data) : Buffer.alloc(1024, 0xd5);
        if (known?.codec === codec && silence?.equals(known.silence)) {
            return;
        }
        // without silence to fill in, ffmpeg would wait for the first real sound: nothing worth remembering
        this.o.onAudioProfile?.(
            silence ? { codec, silence, frameMs: codec === 'aac-lc' ? audioFrameMs(data) : 64 } : undefined,
        );
    }

    private write(kind: 'v' | 'a', data: Buffer): void {
        if (!this.ffmpeg) {
            this.pending.push({ kind, data });
            return;
        }
        const sink = kind === 'v' ? this.videoIn : this.audioIn;
        if (sink && !sink.destroyed && !sink.write(data) && kind === 'v') {
            // ffmpeg is behind: let the SDK queue (and resync at the next IDR) instead of buffering here.
            this.consumer.pause?.();
            sink.once('drain', () => this.consumer.resume?.());
        }
    }

    private startFfmpeg(): void {
        if (this.ended || this.ffmpeg || !this.videoCodec) {
            return;
        }
        const args = ffmpegArgs(this.videoCodec, this.audioCodec, this.o.target);
        this.o.log.debug(`[${this.o.stream}] ffmpeg ${args.join(' ').replace(/\/\/[^@/]*@/, '//***@')}`);
        const proc = spawn(this.o.ffmpeg, args, {
            stdio: ['pipe', 'ignore', 'pipe', ...(this.audioCodec ? (['pipe'] as const) : [])],
        });
        this.ffmpeg = proc;
        this.videoIn = proc.stdin ?? undefined;
        this.audioIn = this.audioCodec ? (proc.stdio[3] as Writable) : undefined;
        for (const s of [this.videoIn, this.audioIn]) {
            s?.on('error', () => undefined); // EPIPE when ffmpeg ends first; the exit handler reports it
        }
        let stderr = '';
        proc.stderr?.on('data', (b: Buffer) => (stderr = (stderr + b.toString()).slice(-500)));
        proc.on('error', e => this.end(`ffmpeg failed to start: ${e.message}`));
        proc.on('exit', code => this.end(`ffmpeg exited (code ${code ?? '?'})${stderr ? `: ${stderr.trim()}` : ''}`));

        const pending = this.pending;
        this.pending = [];
        for (const p of pending) {
            this.write(p.kind, p.data);
        }
        if (this.audioCodec && this.silence) {
            this.lastAudioAt = Date.now();
            this.scheduleSilence();
        }
        this.started = true;
        this.watchVideo();
        this.waitReady(Date.now() + (this.o.readyTimeoutMs ?? 20_000));
    }

    /**
     * Battery cameras send their sound in bursts with long pauses. A browser player (MSE) only plays while both
     * tracks have data, so the picture froze/stayed black. Whenever the camera's sound pauses for more than two
     * frames, silence keeps the audio track running at its real rate; the camera's own frames take over again as
     * soon as they arrive.
     */
    private scheduleSilence(): void {
        this.audioTick = this.timers.set(() => {
            if (this.ended || !this.silence) {
                return;
            }
            // one silent frame per frame interval while the camera's own sound pauses (lastAudioAt only moves
            // with real frames), so the audio track keeps its real rate
            if (Date.now() - this.lastAudioAt > this.audioFrameMs * 2) {
                this.stats.silence++;
                this.write('a', this.silence);
            }
            this.scheduleSilence();
        }, this.audioFrameMs);
    }

    /** Remember the longest time without a picture: the log then tells a choppy stream from one that stopped. */
    private notePause(): void {
        if (this.lastVideoAt) {
            this.stats.longestPauseMs = Math.max(this.stats.longestPauseMs, Date.now() - this.lastVideoAt);
        }
    }

    /**
     * End the stream when the camera stops sending pictures without closing it. Nothing else notices: the silence
     * filled in for missing sound keeps ffmpeg and go2rtc going.
     */
    private watchVideo(): void {
        const left = this.lastVideoAt + (this.o.stallMs ?? 5000) - Date.now();
        if (left <= 0) {
            this.end('the camera sends no more pictures', true, true);
            return;
        }
        this.stallTick = this.timers.set(() => this.watchVideo(), left);
    }

    /**
     * End the stream when its last player has left. A stream nobody has opened yet is left alone unless `unwatchedMs`
     * says otherwise: it may be meant for a still, a script or a player that takes its time.
     */
    private watchViewers(playableAt = Date.now(), lastSeenAt?: number): void {
        const { viewers, idleMs, unwatchedMs } = this.o;
        if (!viewers || (!idleMs && !unwatchedMs)) {
            return;
        }
        this.viewerTick = this.timers.set(
            () => {
                viewers()
                    .catch(() => undefined) // go2rtc is busy: ask again
                    .then(count => {
                        if (this.ended) {
                            return;
                        }
                        const limit = lastSeenAt === undefined ? unwatchedMs?.() : idleMs;
                        if (count === 0 && limit && Date.now() - (lastSeenAt ?? playableAt) >= limit) {
                            this.end(UNWATCHED);
                            return;
                        }
                        // an unknown count must not end the stream
                        const seen = count || (count === undefined && lastSeenAt !== undefined);
                        this.watchViewers(playableAt, seen ? Date.now() : lastSeenAt);
                    })
                    .catch(e => this.o.log.warn(`[${this.o.stream}] ${String(e)}`));
            },
            Math.min(VIEWER_POLL_MS, idleMs || VIEWER_POLL_MS),
        );
    }

    /** Poll `ready` until the player side has the stream, then report the session active. */
    private waitReady(deadline: number): void {
        if (this.ended) {
            return;
        }
        const check = this.o.ready ?? (() => Promise.resolve(true));
        check().then(
            ok => {
                if (this.ended) {
                    return;
                }
                if (ok) {
                    this.playable = true;
                    this.watchViewers();
                    this.o.onActive();
                } else if (Date.now() > deadline) {
                    this.end('the player received no data from the camera (go2rtc has no stream)');
                } else {
                    this.timerHandles.push(this.timers.set(() => this.waitReady(deadline), READY_POLL_MS));
                }
            },
            () => {
                if (Date.now() > deadline) {
                    this.end('go2rtc did not answer');
                } else if (!this.ended) {
                    this.timerHandles.push(this.timers.set(() => this.waitReady(deadline), READY_POLL_MS));
                }
            },
        );
    }

    /** Stop the stream (idempotent). */
    public stop(reason = 'stopped'): void {
        this.end(reason);
    }

    private end(reason: string, retryable = false, stalled = false): void {
        if (this.ended) {
            return;
        }
        this.ended = true;
        for (const t of this.timerHandles) {
            this.timers.clear(t);
        }
        for (const t of [this.audioTick, this.stallTick, this.viewerTick]) {
            if (t !== undefined) {
                this.timers.clear(t);
            }
        }
        this.notePause();
        const st = this.stats;
        this.o.log.debug(
            `[${this.o.stream}] ${st.video} video frames (${st.keyframes} keyframes), ${st.audio} audio frames` +
                `${this.audioCodec ? ` (${this.audioCodec})` : ''}, ${st.silence} silence frames filled in, ` +
                `longest pause without a picture ${(st.longestPauseMs / 1000).toFixed(1)} s`,
        );
        this.pending = [];
        try {
            this.consumer.stop();
        } catch {
            // already gone
        }
        const proc = this.ffmpeg;
        if (proc && proc.exitCode === null) {
            this.videoIn?.end();
            this.audioIn?.end();
            const kill = this.timers.set(() => proc.kill('SIGKILL'), 3000);
            proc.once('exit', () => this.timers.clear(kill));
            proc.kill('SIGTERM');
        }
        this.o.onEnded(reason, retryable && !this.playable, stalled);
    }
}
