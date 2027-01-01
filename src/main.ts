/*
 * ioBroker.eufy-next — Anker eufy devices in ioBroker, built on @mega-yfue/eufy-sdk.
 *
 * The object tree is generated from each device's own manifest (`dev.describe()`), so it mirrors exactly
 * what the SDK can read and write on that device — no per-model code lives in this adapter.
 */
import * as utils from '@iobroker/adapter-core';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import type { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import type {
    AnyDeviceEvent,
    AvailabilityObservation,
    Device,
    DeviceState,
    EufyDevice,
    EufyMega,
    LoginResult,
    SessionStore,
} from '@mega-yfue/eufy-sdk' with { 'resolution-mode': 'import' };
import {
    type CapabilityDescriptorLike,
    type DeviceManifestLike,
    type ReadDescriptorLike,
    type StateCommon,
    type ValueCodec,
    fromStateValue,
    humanize,
    parseJsonArgs,
    planAction,
    readCommon,
    sanitizeId,
    toStateValue,
} from './lib/mapping';
import { firstSound, talk, untilSilent } from './lib/talk';
import { type TalkbackLike, announce, loadSound } from './lib/announce';
import { recordClip } from './lib/clip';
import { EventHistory, type HistoryEntry, recognisedPerson } from './lib/event-history';
import { Go2rtcBinary, hasGo2rtcFor } from './lib/go2rtc-binary';
import {
    type AudioProfile,
    type Go2rtcOptions,
    type LiveConsumerLike,
    type TimerApi,
    nodeTimers,
    Go2rtcServer,
    LiveSession,
    CAMERA_STOPPED,
    UNWATCHED,
    detectHostname,
    playerUrls,
    talkUrl,
    usedPorts,
    pushUrl,
} from './lib/livestream';
import { type ImageSession, decodeThumbnail, requestStationImage, stationImagePaths } from './lib/event-image';
import { OnDemandServer, fixedStream } from './lib/on-demand';
import { type RecordingData, type RecordingRef, recordingOf, writeRecording } from './lib/recording';
import { type EventImageResult, completeJpeg, downloadError, waitForEventImage } from './lib/snapshot';

// The SDK is ESM-only and loaded with a dynamic import(); this is the type of that module.
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
type Sdk = typeof import('@mega-yfue/eufy-sdk', { with: { 'resolution-mode': 'import' } });

/** setTimeout/setInterval cannot wait longer than this (2^31 - 1 ms). */
const MAX_TIMER_MS = 2_147_483_647;

/** Where a property announced by the SDK lands in the object tree. */
interface PropertyTarget {
    id: string;
    codec: ValueCodec;
    type: ioBroker.CommonType;
    capAccessor: string;
    readAccessor: string;
}

/** Everything the adapter keeps per device. */
interface DeviceHandle {
    sn: string;
    /** Sanitised serial used as the object id. */
    oid: string;
    /** Held strongly: the SDK only announces property changes for Device objects someone still holds. */
    dev: Device;
    manifest: DeviceManifestLike;
    /** The cloud record (station serial etc.), kept for rebuilds. */
    rec: EufyDevice;
    /** property name → every state showing it (one property can back reads in several capabilities). */
    properties: Map<string, PropertyTarget[]>;
}

/** A livestream being started, until its session exists; `cancelled` when it was stopped before that. */
/** What a start that follows another one has to know. */
interface LiveFollowUp {
    /** How many starts in a row the camera did not deliver for. */
    retries: number;
    delayMs: number;
    /** How often the stream was opened again after it had stalled. */
    reopened: number;
    /** When the maximum duration of the first start ends. */
    until?: number;
}

interface PendingStart {
    cancelled: boolean;
}

type WriteHandler = (value: ioBroker.StateValue) => Promise<void>;

/** Events that come with a camera thumbnail worth keeping as the latest snapshot. */
const SNAPSHOT_EVENTS = new Set([
    'motion',
    'personDetected',
    'strangerDetected',
    'doorbellPress',
    'petDetection',
    'vehicleDetected',
    'packageDelivered',
    'packageTaken',
    'dogDetected',
]);

/** Events that start the livestream of a camera with `livestream.autoStart`. */
const PREWARM_EVENTS = new Set(['doorbellPress', 'personDetected', 'strangerDetected']);

/** How often go2rtc is checked while it has to run all the time for the fixed livestream addresses. */
const GO2RTC_CHECK_MS = 60_000;

/** Pauses before a livestream start that failed is tried again, one entry per further attempt. */
const LIVE_RETRY_MS = [250, 1000];
/** Only a start that failed sooner than this (the camera refused it) is worth the last attempt. */
const LIVE_QUICK_FAILURE_MS = 10_000;

/**
 * Pause before a livestream that stopped sending pictures is opened again. The SDK keeps a camera stream for 8 s after
 * it was left and would hand the stuck one to a start before that.
 */
const LIVE_REOPEN_MS = 9000;
/** A stream taken over from an earlier start ends within this time when its battery budget had run out (10 s grace). */
const LIVE_TAKEOVER_MS = 20_000;
/** How often one livestream is opened again. */
const LIVE_REOPEN_MAX = 3;
/** After that a stream with long pauses is left running, and only one without any picture for this long ends. */
const LIVE_LAST_STALL_MS = 30_000;

/** Pause before a PTZ command is sent again after the connection to the camera closed under it. */
const PTZ_RETRY_MS = 500;

/** How long to wait for the connection to a HomeBase before a picture is read from it. */
const STATION_CONNECT_MS = 15_000;

/** go2rtc ends when no livestream has run for this long. */
const GO2RTC_IDLE_MS = 60_000;

const RELOGIN_DEFAULT_MS = 5 * 60_000;

/** How often a device without a product description is set up again before the adapter leaves it as it is. */
const MAX_DESCRIBE_RETRIES = 3;

class EufyNext extends utils.Adapter {
    private sdk?: Sdk;
    private eufy?: EufyMega;
    private readonly devices = new Map<string, DeviceHandle>();
    private readonly writeHandlers = new Map<string, WriteHandler>();
    private readonly createdObjects = new Set<string>();
    private readonly eventResetTimers = new Map<string, ioBroker.Timeout>();
    private reloginTimer?: ioBroker.Timeout;
    private sessionStore?: SessionStore;
    /** Devices set up without their product description, by serial, and how often they were set up again since. */
    private readonly undescribed = new Map<string, number>();
    private describeTimer?: ioBroker.Timeout;
    private excluded = new Set<string>();
    private loginInFlight = false;
    private devicesLoaded = false;
    private go2rtc?: Go2rtcServer;
    private go2rtcOpts?: Go2rtcOptions;
    private readonly liveSessions = new Map<string, LiveSession>();
    /** When each camera's last livestream ended. */
    private readonly liveEndedAt = new Map<string, number>();
    /** Livestreams being started (or waiting for their second attempt), by serial. */
    private readonly liveStarts = new Map<string, PendingStart>();
    private go2rtcIdleTimer?: ioBroker.Timeout;
    /** Cameras a clip is being recorded from. */
    private readonly clips = new Set<string>();
    /** Livestreams that only run for a clip; they end with it. */
    private readonly clipStreams = new Set<string>();
    private readonly clipAbort = new AbortController();
    /** The sound of each camera, as its last livestream had it. */
    private readonly audioProfiles = new Map<string, AudioProfile>();
    /** P2P id by serial, of every device on the account: thumbnails are encrypted with their station's. */
    private readonly p2pDids = new Map<string, string>();
    /** Livestreams the adapter started for an event; they end when nobody opens them. */
    private readonly prewarmed = new Set<string>();
    /** Set while the livestreams have fixed addresses that start them. */
    private onDemand?: OnDemandServer;
    private go2rtcCheckTimer?: ioBroker.Timeout;
    /** Cameras whose stream ended while players with the fixed address may still be open: those must not restart it. */
    private readonly liveEnded = new Set<string>();
    private history?: EventHistory;
    /** The recording that belongs to the last event of a camera. */
    private readonly lastRecording = new Map<string, { ref?: RecordingRef; time: number; event: string }>();
    private readonly recordingLoads = new Set<string>();
    /** Cameras an announcement is being played on. */
    private readonly speaking = new Set<string>();
    /** The latest conversation from a browser, by camera. */
    private readonly talks = new Map<string, { abort: AbortController; done: Promise<void> }>();
    private ffmpegBin?: string;
    private unloading = false;
    /** Certificate + key for the HTTPS player, loaded once at start. */
    private liveCerts?: { cert: string; key: string };

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'eufy-next' });
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    // ----------------------------------------------------------------------------------------------------
    // Lifecycle
    // ----------------------------------------------------------------------------------------------------

    private async onReady(): Promise<void> {
        await this.setStateAsync('info.connection', false, true);
        await this.subscribeStatesAsync('*');
        await this.migrateConfig();

        const [major, minor] = process.versions.node.split('.').map(Number);
        if (major < 24 || (major === 24 && minor < 5)) {
            this.log.warn(
                `eufy-sdk requires Node.js >= 24.5.0 (running ${process.versions.node}). ` +
                    'Login and events usually work, but encrypted camera video may fail. Please upgrade Node.js.',
            );
        }

        if (!this.config.email || !this.config.password) {
            await this.setLoginStatus('no_credentials', 'Please enter e-mail and password in the instance settings.');
            this.log.error('No eufy credentials configured — please open the instance settings.');
            return;
        }

        this.excluded = new Set(
            (this.config.excludeDevices || '')
                .split(/[,;\s]+/)
                .map(s => s.trim())
                .filter(Boolean),
        );

        try {
            this.sdk = await import('@mega-yfue/eufy-sdk');
        } catch (e) {
            this.log.error(`Cannot load @mega-yfue/eufy-sdk: ${errText(e)}`);
            return;
        }

        if (this.config.liveEnabled !== false && this.config.secure) {
            await this.loadLiveCertificates();
        }

        await this.loadEventHistory();
        await this.startOnDemand();

        this.eufy = this.createClient(this.sdk);
        this.wireClientEvents(this.eufy);
        await this.startLogin();
    }

    private async onUnload(callback: () => void): Promise<void> {
        this.unloading = true;
        try {
            if (this.reloginTimer) {
                this.clearTimeout(this.reloginTimer);
            }
            if (this.describeTimer) {
                this.clearTimeout(this.describeTimer);
            }
            for (const t of this.eventResetTimers.values()) {
                this.clearTimeout(t);
            }
            this.eventResetTimers.clear();
            for (const s of this.liveStarts.values()) {
                s.cancelled = true;
            }
            for (const s of this.liveSessions.values()) {
                s.stop('adapter stopping');
            }
            this.liveSessions.clear();
            this.clipAbort.abort();
            if (this.go2rtcCheckTimer) {
                this.clearTimeout(this.go2rtcCheckTimer);
            }
            this.onDemand?.close();
            await this.go2rtc?.stop();
            if (this.eufy) {
                // the adapter's own timers are refused while unloading
                await Promise.race([this.eufy.disconnect(), sleep(4000)]);
            }
            this.devices.clear();
            await this.setStateAsync('info.connection', false, true);
        } catch {
            // ignore — shutting down
        } finally {
            callback();
        }
    }

    /** The adapter's own timers for the livestream module: js-controller clears them when the instance stops. */
    private adapterTimers(): TimerApi {
        // While unloading, the adapter refuses new timers, but stopping ffmpeg/go2rtc still needs its kill timeout.
        return {
            set: (fn, ms) => (this.unloading ? nodeTimers.set(fn, ms) : this.setTimeout(fn, ms)),
            clear: handle =>
                this.unloading ? nodeTimers.clear(handle) : this.clearTimeout(handle as ioBroker.Timeout),
        };
    }

    /** Run a promise in the background; a rejection is logged instead of becoming an unhandled rejection. */
    private bg(p: Promise<unknown>): void {
        p.catch(e => this.log.warn(`Background task failed: ${errText(e)}`));
    }

    // ----------------------------------------------------------------------------------------------------
    // Client + login
    // ----------------------------------------------------------------------------------------------------

    private dataDir(): string {
        const dir = utils.getAbsoluteInstanceDataDir(this);
        if (!existsSync(dir)) {
            mkdirSync(dir, { recursive: true });
        }
        return dir;
    }

    /**
     * A stable identity for this instance. The SDK otherwise derives one from the credentials, which would make
     * this adapter look like the SAME phone as any other eufy-sdk client on the account and the two would keep
     * evicting each other's session.
     */
    private openudid(): string {
        if (this.config.openudid?.trim()) {
            return this.config.openudid.trim();
        }
        const file = path.join(this.dataDir(), 'identity.json');
        try {
            const stored = JSON.parse(readFileSync(file, 'utf-8')) as { openudid?: string };
            if (stored.openudid) {
                return stored.openudid;
            }
        } catch {
            // first start
        }
        const openudid = randomUUID().replace(/-/g, '');
        writeFileSync(file, JSON.stringify({ openudid }), { mode: 0o600 });
        return openudid;
    }

    /** How often the SDK re-reads the cloud device list. */
    private pollMs(): number {
        return clampNumber(this.config.pollIntervalMin, 1, 1440, 10) * 60_000;
    }

    private createClient(sdk: Sdk): EufyMega {
        const dir = this.dataDir();
        const log = this.log;
        const verbose = !!this.config.sdkDebug;
        const ffmpegPath = this.ffmpeg();
        this.sessionStore = new sdk.FileSessionStore(path.join(dir, 'session.json'));
        return new sdk.EufyMega({
            email: this.config.email.trim(),
            password: this.config.password,
            countryCode: (this.config.countryCode || 'DE').trim().toUpperCase(),
            openudid: this.openudid(),
            store: this.sessionStore,
            pushStore: new sdk.FileFcmStore(path.join(dir, 'push.json')),
            pollMs: this.pollMs(),
            ...(ffmpegPath ? { ffmpegPath } : {}),
            logger: {
                debug: (m: string, ...a: unknown[]) => log.debug(`[sdk] ${fmt(m, a)}`),
                info: (m: string, ...a: unknown[]) => (verbose ? log.info : log.debug)(`[sdk] ${fmt(m, a)}`),
                warn: (m: string, ...a: unknown[]) => (verbose ? log.warn : log.debug)(`[sdk] ${fmt(m, a)}`),
                error: (m: string, ...a: unknown[]) => log.warn(`[sdk] ${fmt(m, a)}`),
            },
        });
    }

    /**
     * 0.8.0 renamed the player's web server settings to the ioBroker standard names (`port`, `secure`, `certPublic`,
     * `certPrivate`). Carry an older instance's values over once; changing the instance object restarts the adapter.
     */
    private async migrateConfig(): Promise<void> {
        const renamed: Record<string, string> = {
            liveApiPort: 'port',
            liveHttps: 'secure',
            liveCertPublic: 'certPublic',
            liveCertPrivate: 'certPrivate',
        };
        const id = `system.adapter.${this.namespace}`;
        const obj = await this.getForeignObjectAsync(id);
        const native = obj?.native as Record<string, unknown> | undefined;
        if (!obj || !native || !Object.keys(renamed).some(k => k in native)) {
            return;
        }
        const config = this.config as unknown as Record<string, unknown>;
        for (const [from, to] of Object.entries(renamed)) {
            if (from in native) {
                native[to] = native[from];
                config[to] = native[from];
                delete native[from];
            }
        }
        this.log.info(
            'Moved the livestream web server settings to the standard names port/secure/certPublic/certPrivate',
        );
        await this.setForeignObjectAsync(id, obj);
    }

    /** The ioBroker certificates chosen for the HTTPS player (system.certificates). */
    private async loadLiveCertificates(): Promise<void> {
        try {
            const res = (await this.getCertificatesAsync(
                this.config.certPublic || undefined,
                this.config.certPrivate || undefined,
            )) as unknown as [{ cert?: string; key?: string }?];
            const certs = res?.[0];
            if (certs?.cert && certs.key) {
                this.liveCerts = { cert: certs.cert, key: certs.key };
                return;
            }
            this.log.warn('Livestream HTTPS: no certificate/key found — the player falls back to HTTP');
        } catch (e) {
            this.log.warn(`Livestream HTTPS: cannot read certificates (${errText(e)}) — the player falls back to HTTP`);
        }
    }

    /**
     * ffmpeg to run: the configured path, else the bundled ffmpeg-static, else plain `ffmpeg` (resolved from PATH
     * by the operating system when it is started).
     */
    private ffmpeg(): string {
        if (this.ffmpegBin === undefined) {
            this.ffmpegBin = this.config.ffmpegPath?.trim() || bundledFfmpeg() || 'ffmpeg';
            this.log.debug(`ffmpeg: ${this.ffmpegBin}`);
        }
        return this.ffmpegBin;
    }

    /** Where eufy sends the 2FA code: 2 = e-mail (default), 1 = SMS. */
    private messageType(): number {
        return this.config.verifyMethod === 'sms' ? 1 : 2;
    }

    private async startLogin(): Promise<void> {
        if (!this.eufy || this.loginInFlight) {
            return;
        }
        this.loginInFlight = true;
        try {
            await this.setLoginStatus('logging_in', 'Logging in to the eufy cloud…');
            await this.handleLoginResult(await this.eufy.login({ messageType: this.messageType() }));
        } catch (e) {
            await this.onLoginError(e);
        } finally {
            this.loginInFlight = false;
        }
    }

    private async handleLoginResult(r: LoginResult): Promise<void> {
        switch (r.status) {
            case 'ok':
                await this.setStateAsync('info.captchaImage', '', true);
                await this.setLoginStatus('ok', 'Logged in');
                this.log.info('Logged in to the eufy cloud');
                await this.loadDevices();
                return;
            case 'captcha':
                await this.setStateAsync('info.captchaImage', r.image, true);
                await this.setLoginStatus(
                    'captcha',
                    r.retry ? 'Wrong captcha answer — please try again.' : 'Captcha required.',
                );
                this.log.warn(
                    `eufy requests a captcha${r.retry ? ' (previous answer was wrong)' : ''}. Open the instance ` +
                        `settings ("Login" tab) or view state ${this.namespace}.info.captchaImage, then write the ` +
                        `characters to ${this.namespace}.auth.captchaAnswer.`,
                );
                return;
            case '2fa':
                await this.setLoginStatus('2fa', `Verification code sent (${r.method}).`);
                this.log.warn(
                    `eufy sent a verification code (${r.method}). Enter it in the instance settings ("Login" tab) ` +
                        `or write it to ${this.namespace}.auth.verifyCode. Do not restart the adapter meanwhile.`,
                );
                return;
        }
    }

    private async onLoginError(e: unknown): Promise<void> {
        const retryAfter = (e as { retryAfterMs?: number })?.retryAfterMs;
        const retryMs = Math.max(retryAfter ?? 0, RELOGIN_DEFAULT_MS);
        await this.setLoginStatus('error', errText(e));
        await this.setStateAsync('info.connection', false, true);
        this.log.error(`eufy login failed: ${errText(e)} — retrying in ${Math.round(retryMs / 60_000)} min`);
        this.scheduleRelogin(retryMs);
    }

    private scheduleRelogin(ms: number): void {
        if (this.reloginTimer) {
            this.clearTimeout(this.reloginTimer);
        }
        this.reloginTimer = this.setTimeout(() => {
            this.reloginTimer = undefined;
            this.bg(this.startLogin());
        }, ms);
    }

    private async submitVerifyCode(code: string): Promise<string> {
        if (!this.eufy) {
            throw new Error('adapter not ready');
        }
        const r = await this.eufy.submitVerifyCode(code.trim());
        await this.handleLoginResult(r);
        return r.status;
    }

    private async solveCaptcha(answer: string): Promise<string> {
        if (!this.eufy) {
            throw new Error('adapter not ready');
        }
        const r = await this.eufy.solveCaptcha(answer.trim(), { messageType: this.messageType() });
        await this.handleLoginResult(r);
        return r.status;
    }

    /** Forget the stored session and log in from scratch (may trigger 2FA). */
    private async relogin(): Promise<void> {
        if (!this.eufy) {
            return;
        }
        this.devicesLoaded = false;
        await this.setStateAsync('info.connection', false, true);
        try {
            await this.eufy.disconnect();
        } catch {
            // ignore
        }
        this.eufy.clearSession();
        await this.startLogin();
    }

    private async setLoginStatus(status: string, message: string): Promise<void> {
        await this.setStateAsync('info.loginStatus', status, true);
        await this.setStateAsync('info.loginMessage', message, true);
    }

    // ----------------------------------------------------------------------------------------------------
    // SDK events
    // ----------------------------------------------------------------------------------------------------

    private wireClientEvents(eufy: EufyMega): void {
        eufy.on('error', (err: Error) => {
            // The push-check step after the token registration is best-effort in the SDK; the cloud
            // commonly answers -1 there while push delivery works. Not worth a warning on every start.
            if (err.message.includes('/app/review/app_push_check')) {
                this.log.debug(`eufy: ${err.message} (best-effort push check, ignored)`);
                return;
            }
            this.log.warn(`eufy: ${err.message}`);
        });

        eufy.on('sessionExpired', err => {
            this.devicesLoaded = false;
            this.bg(this.setStateAsync('info.connection', false, true));
            const retryMs = Math.max(err.retryAfterMs || 0, 60_000);
            this.log.warn(
                `eufy session expired${err.contended ? ' (another client is using the same identity)' : ''} — ` +
                    `logging in again in ${Math.round(retryMs / 1000)} s`,
            );
            this.bg(this.setLoginStatus('error', err.message));
            this.scheduleRelogin(retryMs);
        });

        eufy.on('connect', () => this.bg(this.setStateAsync('info.mqttConnected', true, true)));
        eufy.on('disconnect', () => this.bg(this.setStateAsync('info.mqttConnected', false, true)));
        eufy.on('pushConnect', () => this.bg(this.setStateAsync('info.pushConnected', true, true)));
        eufy.on('pushDisconnect', () => this.bg(this.setStateAsync('info.pushConnected', false, true)));
        eufy.on('p2pConnect', (stationSn: string) => this.bg(this.setP2p(stationSn, true)));
        eufy.on('p2pClose', (stationSn: string) => this.bg(this.setP2p(stationSn, false)));

        eufy.on('propertyChanged', e => {
            if (e.deviceSn) {
                this.bg(this.onPropertyChanged(e.deviceSn, e.property, e.value));
            }
        });

        eufy.on('event', (e: AnyDeviceEvent) => {
            if (e.eventName !== 'propertyChanged') {
                this.bg(this.onDeviceEvent(e));
            }
        });

        eufy.on('deviceState', (s: DeviceState) => {
            const h = this.devices.get(s.sn);
            if (h && s.lastSeenMs) {
                this.bg(this.setStateAsync(`${h.oid}.info.lastSeen`, s.lastSeenMs, true));
            }
        });

        eufy.on('availability', (o: AvailabilityObservation) => {
            const h = this.devices.get(o.entity.sn);
            if (h) {
                this.bg(this.setAvailable(h, o.availability === 'available'));
            }
        });

        eufy.on('deviceAdded', (d: EufyDevice) => {
            this.log.info(`New eufy device on the account: ${d.name ?? d.model} (${d.sn})`);
            if (this.devicesLoaded) {
                void this.syncDevice(d).catch(e => this.log.warn(`Cannot add ${d.sn}: ${errText(e)}`));
            }
        });

        eufy.on('deviceRemoved', (d: EufyDevice) => {
            const h = this.devices.get(d.sn);
            this.log.info(`eufy device removed from the account: ${d.name ?? d.model} (${d.sn})`);
            if (h) {
                this.devices.delete(d.sn);
                this.bg(this.setAvailable(h, false));
            }
        });

        eufy.on('deviceCapabilities', info => {
            const h = this.devices.get(info.deviceSn);
            if (h) {
                this.log.info(`${info.deviceSn} gained capabilities: ${info.gained.join(', ')}`);
                void this.buildDeviceTree(h).catch(e => this.log.warn(`Rebuild ${h.sn} failed: ${errText(e)}`));
            }
        });
    }

    private async onPropertyChanged(sn: string, property: string, value: unknown): Promise<void> {
        const h = this.devices.get(sn);
        const targets = h?.properties.get(property);
        if (!h || !targets) {
            return;
        }
        for (const t of targets) {
            // `value` is absent for payload-shaped properties: "this moved, re-read it" — the getter has the lifted value.
            const v = value !== undefined ? value : this.readGetter(h, t.capAccessor, t.readAccessor);
            await this.setStateAsync(t.id, toStateValue(v, t.codec, t.type), true);
        }
    }

    private async onDeviceEvent(e: AnyDeviceEvent): Promise<void> {
        const sn = e.deviceSn ?? e.stationSn;
        const h = sn ? this.devices.get(sn) : undefined;
        if (!h) {
            this.log.debug(`event ${e.eventName} for unknown device ${sn ?? '-'}`);
            return;
        }
        // Look before the first await: what the SDK holds now is the picture of an earlier event.
        const wantsImage = this.config.saveSnapshots && SNAPSHOT_EVENTS.has(e.eventName) && !!e.deviceSn;
        const earlierImage = wantsImage ? this.storedThumbnail(h).catch(() => undefined) : undefined;
        const base = `${h.oid}.events.${sanitizeId(e.eventName)}`;
        await this.ensureEventObjects(base, e.eventName);
        const now = Date.now();
        const ref = recordingOf(e as unknown as Record<string, unknown>);
        // an event whose path is empty was not recorded: an older recording must not pass for its own
        if (ref || (SNAPSHOT_EVENTS.has(e.eventName) && typeof (e as { file_path?: unknown }).file_path === 'string')) {
            this.lastRecording.set(h.sn, { ref, time: now, event: e.eventName });
        }
        const thumbnailUrl = (e as { thumbnailUrl?: unknown }).thumbnailUrl;
        const url = typeof thumbnailUrl === 'string' && thumbnailUrl ? thumbnailUrl : undefined;
        if (wantsImage) {
            this.newestThumbnailUrl.set(h.sn, url);
        }
        if (PREWARM_EVENTS.has(e.eventName)) {
            this.bg(this.prewarm(h, e.eventName));
        }
        await this.setStateAsync(`${base}.payload`, JSON.stringify(e), true);
        if (e.eventName === 'personDetected') {
            // before `lastTriggered`, so that a script it triggers reads the right name
            const person = recognisedPerson(e as unknown as Record<string, unknown>);
            await this.setStateAsync(`${base}.personName`, person.name, true);
            await this.setStateAsync(`${base}.personId`, person.id, true);
        }
        await this.setStateAsync(`${base}.lastTriggered`, now, true);
        await this.setStateAsync(`${base}.triggered`, true, true);
        await this.setStateAsync(`${h.oid}.events.lastEvent`, e.eventName, true);
        const entry =
            SNAPSHOT_EVENTS.has(e.eventName) && e.deviceSn
                ? await this.addToHistory(
                      { time: now, device: h.sn, name: h.manifest.name, event: e.eventName, image: '' },
                      url,
                  )
                : undefined;

        const resetSec = clampNumber(this.config.eventResetSec, 0, 3600, 30);
        if (resetSec > 0) {
            const old = this.eventResetTimers.get(base);
            if (old) {
                this.clearTimeout(old);
            }
            const timer = this.setTimeout(() => {
                this.eventResetTimers.delete(base);
                this.bg(this.setStateAsync(`${base}.triggered`, false, true));
            }, resetSec * 1000);
            if (timer) {
                this.eventResetTimers.set(base, timer);
            }
        }

        if (e.eventName === 'armingModeChanged') {
            // Carries no mode — re-read every property of the device so the new guard mode shows up.
            this.refreshAll(h);
        }

        if (wantsImage) {
            const { cipher } = e as { cipher?: unknown };
            // names only: the values can hold addresses and serial numbers
            const fields = Object.keys(e).join(', ');
            this.bg(
                this.storeEventSnapshot(
                    h,
                    await earlierImage,
                    url,
                    // a camera that is its own station would be woken up for it
                    this.isOwnStation(h) ? [] : stationImagePaths(e as unknown as Record<string, unknown>),
                    `cipher ${typeof cipher === 'number' ? cipher : typeof cipher}, event fields: ${fields}`,
                    entry,
                ),
            );
        }
    }

    // ----------------------------------------------------------------------------------------------------
    // Devices → object tree
    // ----------------------------------------------------------------------------------------------------

    private async loadDevices(): Promise<void> {
        if (!this.eufy) {
            return;
        }
        let list: EufyDevice[];
        try {
            list = await this.eufy.getDevices();
        } catch (e) {
            await this.onLoginError(e);
            return;
        }
        this.log.info(`Found ${list.length} eufy device(s)`);
        for (const d of list) {
            if (d.p2pDid) {
                this.p2pDids.set(d.sn, d.p2pDid);
            }
            if (this.excluded.has(d.sn)) {
                this.log.info(`Skipping excluded device ${d.name ?? d.model} (${d.sn})`);
                continue;
            }
            try {
                await this.syncDevice(d);
            } catch (e) {
                this.log.warn(`Cannot set up device ${d.name ?? d.model} (${d.sn}): ${errText(e)}`);
            }
        }
        this.devicesLoaded = true;
        await this.setStateAsync('info.connection', true, true);
        this.bg(this.keepGo2rtcRunning());
    }

    private async syncDevice(d: EufyDevice, initial = true): Promise<void> {
        if (!this.eufy || this.excluded.has(d.sn)) {
            return;
        }
        const dev = await this.eufy.getDevice(d.sn);
        const h: DeviceHandle = {
            sn: d.sn,
            oid: sanitizeId(d.sn),
            dev,
            manifest: dev.describe(),
            rec: d,
            properties: new Map(),
        };
        this.devices.set(d.sn, h);
        await this.buildDeviceTree(h, initial);
        this.checkDescription(h);
        this.log.info(
            `Device ${h.manifest.name} (${h.manifest.modelName}${h.manifest.model ? `, ${h.manifest.model}` : ''}) ` +
                `ready — capabilities: ${h.manifest.capabilities.join(', ') || 'none'}`,
        );
    }

    /**
     * Whether the SDK holds the cloud's description of this product. Since SDK 0.7 most settings (night vision,
     * status LED, microphone, …) exist only with it, so without it a manifest is incomplete, not smaller. The SDK
     * keeps every description it has fetched in the session.
     */
    private hasDescription(h: DeviceHandle): boolean {
        const raw = h.rec.raw as { device_new_pn?: string } | undefined;
        const code = raw?.device_new_pn || h.rec.model;
        const things = (this.sessionStore?.load()?.things ?? []) as { profile?: { product_code?: string } }[];
        return things.some(t => t?.profile?.product_code === code);
    }

    /** Set a device without a product description up again after the SDK's next poll, which asks the cloud for it. */
    private checkDescription(h: DeviceHandle): void {
        if (this.hasDescription(h)) {
            this.undescribed.delete(h.sn);
            return;
        }
        const tries = this.undescribed.get(h.sn) ?? 0;
        this.undescribed.set(h.sn, tries);
        if (!tries) {
            this.log.info(
                `${h.manifest.name}: the eufy cloud returned no product description, so some settings may be missing. ` +
                    'Existing objects are kept.',
            );
        }
        if (tries >= MAX_DESCRIBE_RETRIES || this.describeTimer) {
            return;
        }
        this.describeTimer = this.setTimeout(() => {
            this.describeTimer = undefined;
            this.bg(this.retryUndescribed());
        }, this.pollMs() + 60_000);
    }

    private async retryUndescribed(): Promise<void> {
        for (const [sn, tries] of [...this.undescribed]) {
            const h = this.devices.get(sn);
            if (!h) {
                this.undescribed.delete(sn);
            } else if (tries < MAX_DESCRIBE_RETRIES) {
                this.undescribed.set(sn, tries + 1);
                await this.syncDevice(h.rec, false);
            }
        }
    }

    private async buildDeviceTree(h: DeviceHandle, initial = false): Promise<void> {
        const rec = h.rec;
        h.manifest = h.dev.describe();
        const m = h.manifest;
        const oid = h.oid;

        await this.extendObjectAsync(oid, {
            type: 'device',
            common: {
                name: m.name || m.modelName || h.sn,
                statusStates: { onlineId: `${this.namespace}.${oid}.info.available` },
            } as ioBroker.DeviceCommon,
            native: { sn: h.sn, model: m.model, codec: m.codec },
        });

        await this.ensureChannel(`${oid}.info`, 'Device information');
        const info: [string, StateCommon, ioBroker.StateValue][] = [
            ['name', stateDef('Name', 'string', 'info.name'), m.name],
            ['serialNumber', stateDef('Serial number', 'string', 'info.serial'), h.sn],
            ['model', stateDef('Model', 'string', 'info.model'), m.model ?? ''],
            ['modelName', stateDef('Model name', 'string', 'info.model'), m.modelName],
            ['codec', stateDef('Device family', 'string', 'text'), m.codec],
            ['capabilities', stateDef('Capabilities', 'string', 'json'), JSON.stringify(m.capabilities)],
            ['available', stateDef('Available', 'boolean', 'indicator.reachable'), true],
            // The type detector needs the inverted counterpart of `available`
            ['unreachable', stateDef('Unreachable', 'boolean', 'indicator.maintenance.unreach'), false],
            ['lastSeen', stateDef('Last seen', 'number', 'value.time'), null],
        ];
        if (rec?.stationSn && rec.stationSn !== h.sn) {
            info.push(['stationSn', stateDef('Station serial', 'string', 'text'), rec.stationSn]);
        }
        for (const [name, common, value] of info) {
            await this.ensureState(`${oid}.info.${name}`, common);
            if (value !== null && !((name === 'available' || name === 'unreachable') && !initial)) {
                await this.setStateAsync(`${oid}.info.${name}`, value, true);
            }
        }
        try {
            const st = this.eufy?.deviceState(h.sn);
            if (st?.lastSeenMs) {
                await this.setStateAsync(`${oid}.info.lastSeen`, st.lastSeenMs, true);
            }
        } catch {
            // not every serial has state yet
        }

        for (const cap of m.details) {
            await this.buildCapability(h, cap);
        }

        await this.ensureChannel(`${oid}.events`, 'Events');
        await this.ensureState(`${oid}.events.lastEvent`, stateDef('Last event', 'string', 'text'));
        for (const ev of new Set(m.details.flatMap(c => c.events))) {
            if (ev !== 'propertyChanged') {
                await this.ensureEventObjects(`${oid}.events.${sanitizeId(ev)}`, ev);
            }
        }

        await this.buildSnapshotObjects(h);
        await this.buildLivestreamObjects(h);
        await this.buildRecordingObjects(h);
        await this.buildSpeakerObjects(h);
        await this.buildStationObjects(h);
        await this.buildPtzZoomObject(h);
        await this.buildPtzPresetObjects(h);
        await this.buildQuickResponseObjects(h);
        await this.removeStaleObjects(h);
    }

    private async buildCapability(h: DeviceHandle, cap: CapabilityDescriptorLike): Promise<void> {
        if (!cap.accessor || (!cap.reads.length && !cap.actions.length)) {
            return;
        }
        const capAccessor = cap.accessor;
        const base = `${h.oid}.${sanitizeId(capAccessor)}`;
        await this.ensureChannel(base, humanize(cap.capability));

        const plans = cap.actions.map(a => planAction(cap, a));
        const boundReads = new Map(
            plans.flatMap(p => (p.kind === 'bindRead' ? [[p.readAccessor, p.action.name] as const] : [])),
        );

        for (const r of cap.reads) {
            const actionName = boundReads.get(r.accessor);
            // a read driven by a stateful action is writable: derive its role as such
            const { common, codec } = readCommon(actionName ? { ...r, writable: true } : r);
            const id = `${base}.${sanitizeId(r.accessor)}`;
            await this.ensureState(id, common, { property: r.property, kind: r.kind });
            const target: PropertyTarget = { id, codec, type: common.type, capAccessor, readAccessor: r.accessor };
            const targets = (h.properties.get(r.property) ?? []).filter(t => t.id !== id);
            h.properties.set(r.property, [...targets, target]);

            if (common.write) {
                this.writeHandlers.set(`${this.namespace}.${id}`, async val => {
                    const v = fromStateValue(val, codec, common.type);
                    await this.writeRead(h, cap, r, v, actionName);
                });
            }

            const value = this.readGetter(h, capAccessor, r.accessor);
            if (value !== undefined) {
                await this.setStateAsync(id, toStateValue(value, codec, common.type), true);
            }
        }

        for (const p of plans) {
            if (p.kind === 'skip' || p.kind === 'bindRead') {
                continue;
            }
            const id = `${base}.${sanitizeId(p.action.name)}`;
            await this.ensureState(id, p.common, { action: p.action.name, args: p.action.args });
            const name = p.action.name;
            const args = p.action.args ?? [];
            const fullId = `${this.namespace}.${id}`;
            if (p.kind === 'button') {
                this.writeHandlers.set(fullId, async () => this.callAction(h, capAccessor, name, []));
            } else if (p.kind === 'single') {
                const type = p.common.type;
                this.writeHandlers.set(fullId, async val =>
                    this.callAction(h, capAccessor, name, [fromStateValue(val, 'raw', type)]),
                );
            } else {
                this.writeHandlers.set(fullId, async val =>
                    this.callAction(h, capAccessor, name, parseJsonArgs(val, args)),
                );
            }
        }
    }

    /**
     * Delete objects of a device that this version no longer generates (e.g. a control an older version created
     * for a write the device has no evidence for). Event objects are kept: they are created lazily and an event
     * the manifest does not list can still have fired.
     */
    private async removeStaleObjects(h: DeviceHandle): Promise<void> {
        if (!h.manifest.bound || !h.manifest.details.length) {
            return; // an unbound/empty manifest says "ask again later", not "this device has nothing"
        }
        if (!this.hasDescription(h)) {
            return; // incomplete manifest: what it lacks may be back with the description
        }
        const prefix = `${this.namespace}.${h.oid}.`;
        let objs: Record<string, ioBroker.Object>;
        try {
            objs = await this.getForeignObjectsAsync(`${prefix}*`);
        } catch {
            return;
        }
        const stale = Object.keys(objs)
            .map(id => id.slice(this.namespace.length + 1))
            .filter(id => !this.createdObjects.has(id) && !id.startsWith(`${h.oid}.events.`))
            .sort((a, b) => b.length - a.length); // states before their channels
        let removed = 0;
        for (const id of stale) {
            this.writeHandlers.delete(`${this.namespace}.${id}`);
            const custom = (objs[`${this.namespace}.${id}`]?.common as { custom?: Record<string, unknown> } | undefined)
                ?.custom;
            if (custom && Object.keys(custom).length) {
                // History/InfluxDB/SQL settings would be lost for good — keep the object, tell the user
                this.log.warn(
                    `Object ${id} is no longer provided by the device but has custom settings (${Object.keys(custom).join(', ')}) — kept. Delete it manually if it is not needed.`,
                );
                continue;
            }
            this.log.debug(`Removing obsolete object ${id}`);
            await this.delObjectAsync(id);
            removed++;
        }
        if (removed) {
            this.log.info(`${h.manifest.name}: removed ${removed} obsolete object(s)`);
        }
    }

    private async ensureEventObjects(base: string, eventName: string): Promise<void> {
        if (this.createdObjects.has(base)) {
            return;
        }
        await this.ensureChannel(base, humanize(eventName));
        await this.ensureState(`${base}.triggered`, stateDef('Triggered', 'boolean', eventRole(eventName)));
        await this.ensureState(`${base}.lastTriggered`, stateDef('Last triggered', 'number', 'value.time'));
        await this.ensureState(`${base}.payload`, stateDef('Event payload', 'string', 'json'));
        if (eventName === 'personDetected') {
            const who = 'of the recognised person';
            await this.ensureState(`${base}.personName`, stateDef(`Name ${who} (empty: unknown)`, 'string', 'text'));
            await this.ensureState(`${base}.personId`, stateDef(`Number ${who} (0: unknown)`, 'number', 'value'));
        }
        this.createdObjects.add(base);
    }

    private async buildSnapshotObjects(h: DeviceHandle): Promise<void> {
        const camera = this.capObject(h, 'camera');
        if (!camera || typeof camera.snapshotStored !== 'function') {
            return;
        }
        const base = `${h.oid}.snapshot`;
        await this.ensureChannel(base, 'Snapshot');
        await this.ensureState(`${base}.url`, stateDef('Snapshot URL (ioBroker files)', 'string', 'url'));
        await this.ensureState(`${base}.updated`, stateDef('Snapshot updated', 'number', 'value.time'));
        if (this.config.snapshotDataUrl !== false) {
            await this.ensureState(
                `${base}.dataUrl`,
                stateDef('Snapshot as data URL (for <img src>)', 'string', 'url'),
            );
        }
        await this.ensureState(`${base}.refreshStored`, {
            ...stateDef('Load latest event thumbnail', 'boolean', 'button'),
            read: false,
            write: true,
        });
        this.writeHandlers.set(`${this.namespace}.${base}.refreshStored`, () => this.storeSnapshot(h, false));
        if (typeof camera.snapshotLive === 'function') {
            await this.ensureState(`${base}.refreshLive`, {
                ...stateDef('Capture live snapshot (needs ffmpeg, wakes battery cameras)', 'boolean', 'button'),
                read: false,
                write: true,
            });
            this.writeHandlers.set(`${this.namespace}.${base}.refreshLive`, () => this.storeSnapshot(h, true));
            if (this.config.saveSnapshots) {
                await this.ensureSwitch(
                    `${base}.liveFallback`,
                    "Take a still from the camera when an event's thumbnail is missing (wakes battery cameras)",
                );
            }
        }
    }

    /** Devices already told (once per run) that their pushes carry no thumbnail. */
    private readonly thumbnailHinted = new Set<string>();

    /** Counts events and pictures, to tell which of two is the newer one. */
    private snapshotSequence = 0;
    /**
     * The picture stored last per device; a late thumbnail must not replace a newer picture. Stills the adapter takes
     * from a livestream on its own are not in here: the thumbnail of an event replaces them.
     */
    private readonly savedSnapshots = new Map<string, { sequence: number; image: Buffer }>();
    /** Address of the last event thumbnail stored per device: several events can name the same one. */
    private readonly storedThumbnailUrl = new Map<string, string>();

    /** Thumbnail address of the newest event per device. */
    private readonly newestThumbnailUrl = new Map<string, string | undefined>();

    /** The latest event thumbnail the SDK holds; rejects while there is none. */
    private async storedThumbnail(h: DeviceHandle): Promise<unknown> {
        const camera = this.capObject(h, 'camera');
        const fn = camera?.snapshotStored;
        if (typeof fn !== 'function') {
            throw new Error('this device has no stored thumbnails');
        }
        return await (fn as () => Promise<unknown>).call(camera);
    }

    /**
     * Store the thumbnail of an event as soon as the cloud has it.
     *
     * @param h the device
     * @param earlier the picture the SDK already held when the event arrived
     * @param url the thumbnail address named by the event
     * @param files where the HomeBase keeps the picture, as the event says
     * @param about what the event says about its thumbnail, for the log
     * @param entry the event in the list of recent events
     */
    private async storeEventSnapshot(
        h: DeviceHandle,
        earlier: unknown,
        url: string | undefined,
        files: string[],
        about: string,
        entry: HistoryEntry | undefined,
    ): Promise<void> {
        if (typeof this.capObject(h, 'camera')?.snapshotStored !== 'function') {
            return;
        }
        const sequence = ++this.snapshotSequence;
        const result: EventImageResult = await waitForEventImage({
            // the picture of another event that is still being waited for is not this one's either
            isOld: image => image === earlier || image === this.savedSnapshots.get(h.sn)?.image,
            stored: () =>
                url && this.newestThumbnailUrl.get(h.sn) !== url
                    ? // the SDK keeps one picture per camera, and that is the newer event's now
                      Promise.reject(Object.assign(new Error('a newer event arrived'), { reason: 'not-observed' }))
                    : this.storedThumbnail(h),
            download: url || files.length ? () => this.fetchThumbnail(h, url, files) : undefined,
            delay: ms => this.delay(ms),
            superseded: () =>
                this.unloading ||
                // the list of events wants the picture of an older event as well
                (!entry && (this.savedSnapshots.get(h.sn)?.sequence ?? 0) > sequence) ||
                (!!url && this.storedThumbnailUrl.get(h.sn) === url),
            debug: m => this.log.debug(`${h.sn}: ${m}`),
            onMissing: () => this.bg(this.fallbackStill(h, sequence, entry)),
        });
        if (result.image) {
            await this.storeHistoryImage(h, entry, result.image);
            if ((this.savedSnapshots.get(h.sn)?.sequence ?? 0) > sequence) {
                return; // a newer picture is stored already
            }
            if (url) {
                this.storedThumbnailUrl.set(h.sn, url);
            }
            await this.saveSnapshot(h, result.image, sequence);
        } else if (result.failure && url) {
            this.log.info(`${h.manifest.name}: the event's thumbnail could not be loaded (${result.failure})`);
            this.log.debug(`${h.sn}: event without a readable thumbnail: ${about}`);
        } else if (result.failure && !earlier && !this.savedSnapshots.has(h.sn) && !this.thumbnailHinted.has(h.sn)) {
            this.thumbnailHinted.add(h.sn);
            this.log.info(
                `${h.manifest.name}: the event carried no thumbnail, so no snapshot was saved. In the eufy app, ` +
                    `set the camera's notification style to one that includes a thumbnail (not "text only"). (${result.failure})`,
            );
        } else if (result.failure) {
            this.log.debug(`No event thumbnail for ${h.sn}: ${result.failure}`);
        } else if (!this.unloading) {
            this.log.debug(`${h.sn}: event thumbnail not needed any more, a newer picture is stored`);
        }
    }

    // ---- list of recent events

    private async loadEventHistory(): Promise<void> {
        const max = clampNumber(this.config.eventHistoryCount, 0, 50, 20);
        if (!max) {
            await this.setStateAsync('info.recentEvents', '[]', true);
            return;
        }
        this.history = new EventHistory(max);
        this.history.load((await this.getStateAsync('info.recentEvents'))?.val);
    }

    private async addToHistory(entry: HistoryEntry, thumbnail: string | undefined): Promise<HistoryEntry | undefined> {
        const { history } = this;
        if (!history) {
            return undefined;
        }
        const dropped = history.add(entry, thumbnail);
        await this.publishHistory();
        const files = new Set(dropped.map(e => e.image).filter(image => image && !history.shows(image)));
        for (const image of files) {
            try {
                await this.delFileAsync(this.namespace, image.slice(`/files/${this.namespace}/`.length));
            } catch (e) {
                this.log.debug(`Cannot delete ${image}: ${errText(e)}`);
            }
        }
        return entry;
    }

    private async publishHistory(): Promise<void> {
        await this.setStateAsync('info.recentEvents', JSON.stringify(this.history), true);
    }

    private async storeHistoryImage(h: DeviceHandle, entry: HistoryEntry | undefined, img: Buffer): Promise<void> {
        const file = `${h.oid}/events/${entry?.time}-${sanitizeId(entry?.event ?? '')}.jpg`;
        if (!entry || !this.history?.setImage(entry, `/files/${this.namespace}/${file}`)) {
            return; // not in the list (any more)
        }
        await this.ensureFilesMeta();
        await this.writeFileAsync(this.namespace, file, img);
        await this.publishHistory();
    }

    /**
     * Take a still from the camera because the event's own picture is missing (`snapshot.liveFallback`). If that
     * picture arrives later after all, it replaces the still.
     *
     * @param h the camera
     * @param sequence which event the still is for
     * @param entry the event in the list of recent events
     */
    private async fallbackStill(h: DeviceHandle, sequence: number, entry: HistoryEntry | undefined): Promise<void> {
        if (this.unloading || (await this.getStateAsync(`${h.oid}.snapshot.liveFallback`))?.val !== true) {
            return;
        }
        let image: Buffer | undefined;
        try {
            const server = this.go2rtc;
            if (server && (this.liveSessions.has(h.sn) || this.liveStarts.has(h.sn))) {
                await this.playableSession(h);
                image = await server.frame(h.oid);
            } else {
                image = await this.liveStill(h);
            }
        } catch (e) {
            this.log.info(`${h.manifest.name}: no still taken instead of the event's thumbnail (${errText(e)})`);
            return;
        }
        if (!image?.length || this.unloading) {
            return;
        }
        this.log.debug(`${h.sn}: still from the camera stored instead of the event's thumbnail`);
        if (!entry?.image) {
            await this.storeHistoryImage(h, entry, image);
        }
        if ((this.savedSnapshots.get(h.sn)?.sequence ?? 0) < sequence) {
            await this.writeSnapshot(h, image);
        }
    }

    /** A new picture from the camera; undefined when the SDK only has an older one. */
    private async liveStill(h: DeviceHandle): Promise<Buffer | undefined> {
        const camera = this.capObject(h, 'camera');
        const fn = camera?.snapshotLive;
        if (typeof fn !== 'function') {
            throw new Error('this camera offers no live snapshot');
        }
        const still = (await (fn as () => Promise<{ jpeg?: unknown; retained?: unknown }>).call(camera)) ?? {};
        return Buffer.isBuffer(still.jpeg) && !still.retained ? still.jpeg : undefined;
    }

    /** Fetch an event's thumbnail from the cloud, or from the HomeBase when the cloud does not have it. */
    private async fetchThumbnail(h: DeviceHandle, url: string | undefined, files: string[]): Promise<Buffer> {
        let failure: unknown = new Error('the event named no address');
        if (url) {
            try {
                return await this.downloadThumbnail(h, url);
            } catch (e) {
                failure = e;
            }
        }
        let stationFailure = '';
        for (const file of files) {
            try {
                const image = this.decodeThumbnail(h, await this.stationImage(h, file));
                if (completeJpeg(image)) {
                    this.log.debug(`${h.sn}: event thumbnail read from the HomeBase (${file})`);
                    return image;
                }
                stationFailure = `no JPEG, ${image.length} bytes, begins ${image.subarray(0, 16).toString('hex')}`;
            } catch (e) {
                stationFailure = errText(e);
            }
            this.log.debug(`${h.sn}: ${file} not read from the HomeBase: ${stationFailure}`);
        }
        if (!files.length && !this.isOwnStation(h)) {
            this.log.debug(`${h.sn}: the event names no picture on the HomeBase`);
        }
        throw new Error(downloadError(failure) + (stationFailure && `; from the HomeBase: ${stationFailure}`));
    }

    private async downloadThumbnail(h: DeviceHandle, url: string): Promise<Buffer> {
        if (!this.eufy) {
            throw new Error('not connected to eufy');
        }
        // without a P2P id the SDK leaves the older wrapper closed, so that other keys can be tried here
        return this.decodeThumbnail(h, await this.eufy.api.downloadImage(url));
    }

    private decodeThumbnail(h: DeviceHandle, data: Buffer): Buffer {
        if (!this.sdk) {
            return data;
        }
        const did = this.p2pDids.get(h.rec.stationSn || h.sn);
        return decodeThumbnail(this.sdk.normalizePushImage(data), did, this.sdk, m => this.log.debug(`${h.sn}: ${m}`));
    }

    /** A picture from the storage of the camera's HomeBase. */
    private async stationImage(h: DeviceHandle, file: string): Promise<Buffer> {
        const { eufy } = this;
        const station = h.rec.stationSn;
        if (!eufy || !station) {
            throw new Error('not connected to eufy');
        }
        try {
            return await eufy.readStationImage(station, file, { timeoutMs: 10_000 });
        } catch (e) {
            // the SDK has this call only for a HomeBase on WebRTC; any other answers over its P2P session
            if (!/not an RTC station/.test(errText(e))) {
                throw e;
            }
        }
        await eufy.connectStation(station, AbortSignal.timeout(STATION_CONNECT_MS));
        const session = eufy.getP2pSessions().get(station) as ImageSession | undefined;
        if (!session) {
            throw new Error('no connection to the HomeBase');
        }
        const raw = (this.devices.get(station)?.rec ?? h.rec).raw as
            { member?: { admin_user_id?: unknown } } | undefined;
        const admin = raw?.member?.admin_user_id;
        const accountId = typeof admin === 'string' && admin ? admin : eufy.api.auth?.userId;
        return await requestStationImage(session, file, accountId, this.adapterTimers());
    }

    /**
     * Store a snapshot the user asked for.
     *
     * @param h the device
     * @param live capture a fresh frame instead of the stored event thumbnail
     */
    private async storeSnapshot(h: DeviceHandle, live: boolean): Promise<void> {
        const camera = this.capObject(h, 'camera');
        const fn = camera?.[live ? 'snapshotLive' : 'snapshotStored'];
        if (typeof fn !== 'function') {
            return;
        }
        let img: unknown;
        try {
            img = await (fn as () => Promise<unknown>).call(camera);
        } catch (e) {
            const why = errText(e);
            if (live) {
                this.log.warn(`Live snapshot for ${h.manifest.name} failed: ${why}`);
            } else {
                this.log.info(`No event thumbnail stored for ${h.manifest.name} yet: ${why}`);
            }
            return;
        }
        // snapshotStored() answers with the JPEG itself, snapshotLive() with { jpeg, width, height }
        const jpeg = Buffer.isBuffer(img) ? img : (img as { jpeg?: unknown } | undefined)?.jpeg;
        if (!Buffer.isBuffer(jpeg) || !jpeg.length) {
            this.log.warn(`${live ? 'Live snapshot' : 'Snapshot'} for ${h.manifest.name} returned no image`);
            return;
        }
        await this.saveSnapshot(h, jpeg);
    }

    private async saveSnapshot(h: DeviceHandle, img: Buffer, sequence = ++this.snapshotSequence): Promise<void> {
        this.savedSnapshots.set(h.sn, { sequence, image: img });
        await this.writeSnapshot(h, img);
    }

    private async writeSnapshot(h: DeviceHandle, img: Buffer): Promise<void> {
        await this.ensureFilesMeta();
        const file = `${h.oid}/snapshot.jpg`;
        await this.writeFileAsync(this.namespace, file, img);
        await this.setStateAsync(`${h.oid}.snapshot.url`, `/files/${this.namespace}/${file}`, true);
        await this.setStateAsync(`${h.oid}.snapshot.updated`, Date.now(), true);
        if (this.config.snapshotDataUrl !== false) {
            await this.setStateAsync(
                `${h.oid}.snapshot.dataUrl`,
                `data:image/jpeg;base64,${img.toString('base64')}`,
                true,
            );
        }
    }

    // ----------------------------------------------------------------------------------------------------
    // Station: reboot + P2P session, PTZ presets, doorbell quick responses
    // ----------------------------------------------------------------------------------------------------

    /** A device that is its own station: a HomeBase, or a camera without one. */
    private isOwnStation(h: DeviceHandle): boolean {
        return !h.rec.stationSn || h.rec.stationSn === h.sn;
    }

    private async buildStationObjects(h: DeviceHandle): Promise<void> {
        if (!this.isOwnStation(h)) {
            return;
        }
        const base = `${h.oid}.station`;
        await this.ensureChannel(base, 'Station');
        await this.ensureState(
            `${base}.p2pConnected`,
            stateDef('P2P session open (opened on demand, closed when idle — not a fault)', 'boolean', 'indicator'),
        );
        // The SDK restarts HomeBases and cameras that are their own station (verified on hardware).
        if (h.manifest.codec === 'station' || h.manifest.codec === 'camera') {
            await this.ensureState(`${base}.reboot`, {
                ...stateDef('Reboot (offline for a minute or two)', 'boolean', 'button'),
                read: false,
                write: true,
            });
            this.writeHandlers.set(`${this.namespace}.${base}.reboot`, async () => {
                this.log.info(`${h.manifest.name}: rebooting`);
                await this.eufy?.reboot(h.sn);
            });
        }
    }

    private async setP2p(stationSn: string, open: boolean): Promise<void> {
        const h = this.devices.get(stationSn);
        if (h && this.createdObjects.has(`${h.oid}.station.p2pConnected`)) {
            await this.setStateAsync(`${h.oid}.station.p2pConnected`, open, true);
        }
    }

    /** `dev.ptz().preset()` — the preset sub-API, when this camera has one. */
    private ptzPresets(h: DeviceHandle): Record<string, unknown> | undefined {
        const ptz = this.capObject(h, 'ptz');
        const fn = ptz?.preset;
        if (typeof fn !== 'function') {
            return undefined;
        }
        try {
            return (fn as () => Record<string, unknown>).call(ptz);
        } catch {
            return undefined;
        }
    }

    /** The SDK offers `zoom` only where the camera reports a zoom lens, but does not describe its argument. */
    private async buildPtzZoomObject(h: DeviceHandle): Promise<void> {
        if (typeof this.capObject(h, 'ptz')?.zoom !== 'function') {
            return;
        }
        const base = `${h.oid}.ptz`;
        await this.ensureChannel(base, 'Ptz');
        await this.ensureState(
            `${base}.zoom`,
            { ...stateDef('Zoom factor (1 = normal)', 'number', 'level'), write: true, min: 1 },
            { command: true },
        );
        this.writeHandlers.set(`${this.namespace}.${base}.zoom`, async val => {
            const factor = Number(val);
            if (!(factor >= 1)) {
                throw new Error(`${String(val)} is not a zoom factor (1 = normal, e.g. 2 or 4)`);
            }
            await this.callPath(h, 'ptz', 'zoom', [factor]);
        });
    }

    private async buildPtzPresetObjects(h: DeviceHandle): Promise<void> {
        const presets = this.ptzPresets(h);
        if (!presets) {
            return;
        }
        const base = `${h.oid}.ptz`;
        await this.ensureChannel(base, 'Ptz');
        const verbs: [string, string, string][] = [
            ['goto', 'presetGoto', 'Move to preset (id)'],
            ['save', 'presetSave', 'Save current position as preset (id)'],
            ['delete', 'presetDelete', 'Delete preset (id)'],
        ];
        for (const [verb, id, name] of verbs) {
            if (typeof presets[verb] !== 'function') {
                continue;
            }
            await this.ensureState(
                `${base}.${id}`,
                { ...stateDef(name, 'number', 'level'), write: true },
                { command: true },
            );
            this.writeHandlers.set(`${this.namespace}.${base}.${id}`, async val => {
                await this.callPath(h, 'ptz', `preset.${verb}`, [Number(val)]);
                if (verb !== 'goto') {
                    await this.refreshPresetList(h);
                }
            });
        }
        if (typeof presets.list === 'function') {
            await this.ensureState(`${base}.presets`, stateDef('Stored presets', 'string', 'json'));
            await this.ensureState(`${base}.presetsRefresh`, {
                ...stateDef('Read stored presets from the camera', 'boolean', 'button'),
                read: false,
                write: true,
            });
            this.writeHandlers.set(`${this.namespace}.${base}.presetsRefresh`, () => this.refreshPresetList(h));
        }
    }

    private async refreshPresetList(h: DeviceHandle): Promise<void> {
        if (!this.createdObjects.has(`${h.oid}.ptz.presets`)) {
            return;
        }
        const list = await this.callPath(h, 'ptz', 'preset.list', []);
        await this.setStateAsync(`${h.oid}.ptz.presets`, JSON.stringify(list ?? []), true);
    }

    private async buildQuickResponseObjects(h: DeviceHandle): Promise<void> {
        const doorbell = this.capObject(h, 'doorbell');
        if (!doorbell || typeof doorbell.playQuickResponse !== 'function') {
            return;
        }
        const base = `${h.oid}.doorbell`;
        await this.ensureChannel(base, 'Doorbell');
        await this.ensureState(
            `${base}.quickResponse`,
            {
                ...stateDef('Play quick response (voice id)', 'number', 'level'),
                write: true,
            },
            { command: true },
        );
        this.writeHandlers.set(`${this.namespace}.${base}.quickResponse`, async val => {
            await this.callPath(h, 'doorbell', 'playQuickResponse', [Number(val)]);
        });
        if (typeof doorbell.quickResponses === 'function') {
            await this.ensureState(`${base}.quickResponses`, stateDef('Available quick responses', 'string', 'json'));
            await this.ensureState(`${base}.quickResponsesRefresh`, {
                ...stateDef('Read quick responses from the doorbell', 'boolean', 'button'),
                read: false,
                write: true,
            });
            this.writeHandlers.set(`${this.namespace}.${base}.quickResponsesRefresh`, async () => {
                const list = await this.callPath(h, 'doorbell', 'quickResponses', []);
                await this.setStateAsync(`${base}.quickResponses`, JSON.stringify(list ?? []), true);
            });
        }
    }

    /**
     * Call `dev.<capability>().<a>.<b>(...args)`: every segment but the last is a sub-API reached by calling it
     * without arguments (`preset.goto` → `ptz().preset().goto(id)`).
     */
    private async callPath(h: DeviceHandle, capability: string, action: string, args: unknown[]): Promise<unknown> {
        let target: unknown = this.capObject(h, capability);
        const segments = action.split('.');
        for (const seg of segments.slice(0, -1)) {
            const sub = (target as Record<string, unknown> | undefined)?.[seg];
            if (typeof sub !== 'function') {
                throw new Error(`${capability}.${action} is not available on ${h.sn}`);
            }
            target = await (sub as () => unknown).call(target);
        }
        const last = segments[segments.length - 1];
        const fn = (target as Record<string, unknown> | undefined)?.[last];
        if (typeof fn !== 'function') {
            throw new Error(`${capability}.${action} is not available on ${h.sn}`);
        }
        this.log.debug(`${h.sn}: ${capability}.${action}(${args.map(a => JSON.stringify(a)).join(', ')})`);
        const call = async (): Promise<unknown> => await (fn as (...a: unknown[]) => unknown).apply(target, args);
        // saving or deleting a preset twice is not the same as doing it once
        return await (capability === 'ptz' && !/save|delete/i.test(action) ? this.repeatIfClosed(h, call) : call());
    }

    /** Run a PTZ command, once more when the connection to the camera closed before it was answered. */
    private async repeatIfClosed<T>(h: DeviceHandle, call: () => Promise<T>): Promise<T> {
        try {
            return await call();
        } catch (e) {
            if (this.unloading || !/data channel closed/.test(errText(e))) {
                throw e;
            }
            this.log.debug(`${h.sn}: ${errText(e)} — sending the PTZ command once more`);
            await this.delay(PTZ_RETRY_MS);
            return await call();
        }
    }

    // ----------------------------------------------------------------------------------------------------
    // Livestream (go2rtc)
    // ----------------------------------------------------------------------------------------------------

    private liveOptions(): Go2rtcOptions | undefined {
        if (this.go2rtcOpts) {
            return this.go2rtcOpts;
        }
        const own = this.config.go2rtcPath?.trim();
        const useOwn = !!own && existsSync(own);
        if (own && !useOwn) {
            this.log.warn(`go2rtc not found at ${own} — using the one the adapter downloads`);
        }
        const ffmpeg = this.ffmpeg();
        if ((!useOwn && !hasGo2rtcFor()) || !ffmpeg) {
            return undefined;
        }
        const port = (v: unknown, d: number): number => {
            const n = Number(v);
            return Number.isInteger(n) && n > 0 && n < 65536 ? n : d;
        };
        const download = new Go2rtcBinary({
            dir: path.join(this.dataDir(), 'go2rtc'),
            log: { info: m => this.log.info(m), warn: m => this.log.warn(m) },
        });
        this.go2rtcOpts = {
            binary: useOwn ? () => Promise.resolve(own) : () => download.get(),
            ffmpeg,
            apiPort: port(this.config.port, 1984),
            rtspPort: port(this.config.liveRtspPort, 8554),
            webrtcPort: port(this.config.liveWebrtcPort, 8555),
            hostname: this.config.liveHostname?.trim() || detectHostname(),
            bind: this.config.bind?.trim() || undefined,
            rtspUsername: this.config.liveRtspUsername?.trim() || undefined,
            rtspPassword: this.config.liveRtspPassword || undefined,
            https: this.liveCerts,
            configFile: path.join(this.dataDir(), 'go2rtc.json'),
            onDemandSource:
                this.onDemand && this.config.liveOnDemand ? stream => this.onDemand!.source(stream) : undefined,
            talkSources:
                this.onDemand && this.config.liveTalk ? stream => this.onDemand!.talkSources(stream) : undefined,
            timers: this.adapterTimers(),
        };
        return this.go2rtcOpts;
    }

    private async buildLivestreamObjects(h: DeviceHandle): Promise<void> {
        const camera = this.capObject(h, 'camera');
        if (this.config.liveEnabled === false || !camera || typeof camera.live !== 'function') {
            return;
        }
        const base = `${h.oid}.livestream`;
        await this.ensureChannel(base, 'Livestream');
        await this.ensureState(`${base}.start`, {
            ...stateDef('Start livestream', 'boolean', 'button.start'),
            read: false,
            write: true,
        });
        await this.ensureState(`${base}.stop`, {
            ...stateDef('Stop livestream', 'boolean', 'button.stop'),
            read: false,
            write: true,
        });
        await this.ensureState(`${base}.url`, stateDef('Player URL (only while streaming)', 'string', 'url'));
        await this.ensureState(`${base}.rtsp`, stateDef('RTSP URL (only while streaming)', 'string', 'url'));
        await this.ensureState(`${base}.active`, stateDef('Streaming (player has data)', 'boolean', 'indicator'));
        await this.ensureState(
            `${base}.error`,
            stateDef('Why the last start failed (empty when fine)', 'string', 'text'),
        );
        this.writeHandlers.set(`${this.namespace}.${base}.start`, () => {
            // somebody wants to watch: keep the stream after the clip, and without a player
            this.clipStreams.delete(h.sn);
            this.prewarmed.delete(h.sn);
            return this.startLive(h);
        });
        this.writeHandlers.set(`${this.namespace}.${base}.stop`, () => {
            if (this.onDemand) {
                this.liveEnded.add(h.sn);
            }
            this.stopLive(h);
            return Promise.resolve();
        });
        await this.ensureSwitch(`${base}.autoStart`, 'Start when the doorbell rings or a person is detected');
        const opts = this.liveOptions();
        if (opts?.onDemandSource) {
            const fixed = playerUrls(opts, fixedStream(h.oid));
            const what = 'starts the livestream when opened';
            await this.ensureState(`${base}.fixedUrl`, stateDef(`Fixed player URL (${what})`, 'string', 'url'));
            await this.ensureState(`${base}.fixedRtsp`, stateDef(`Fixed RTSP URL (${what})`, 'string', 'url'));
            await this.setStateAsync(`${base}.fixedUrl`, fixed.url, true);
            await this.setStateAsync(`${base}.fixedRtsp`, fixed.rtsp, true);
        }
        if (!this.liveSessions.has(h.sn)) {
            await this.setLiveStates(h, undefined);
        }
        this.go2rtcServer()?.register(h.oid);
        await this.buildClipObjects(h);
    }

    /** A setting per camera: the adapter reads the state when it needs it. */
    private async ensureSwitch(id: string, name: string): Promise<void> {
        await this.ensureState(id, { ...stateDef(name, 'boolean', 'switch'), write: true }, { command: true });
        this.writeHandlers.set(`${this.namespace}.${id}`, () => Promise.resolve());
        if (!(await this.getStateAsync(id))) {
            await this.setStateAsync(id, false, true);
        }
    }

    private async buildClipObjects(h: DeviceHandle): Promise<void> {
        const base = `${h.oid}.clip`;
        await this.ensureChannel(base, 'Clip');
        await this.ensureState(`${base}.record`, {
            ...stateDef('Record a clip from the livestream', 'boolean', 'button'),
            read: false,
            write: true,
        });
        await this.ensureState(`${base}.recording`, stateDef('A clip is being recorded', 'boolean', 'indicator'));
        await this.ensureState(`${base}.url`, stateDef('Clip URL (ioBroker files)', 'string', 'url'));
        await this.ensureState(`${base}.path`, stateDef('Clip file on the ioBroker host', 'string', 'text'));
        await this.ensureState(`${base}.updated`, stateDef('Clip recorded', 'number', 'value.time'));
        await this.ensureState(
            `${base}.error`,
            stateDef('Why the last clip failed (empty when fine)', 'string', 'text'),
        );
        if (!this.clips.has(h.sn)) {
            await this.setStateAsync(`${base}.recording`, false, true);
        }
        this.writeHandlers.set(`${this.namespace}.${base}.record`, () => this.makeClip(h));
    }

    /**
     * Record a clip of a camera. A livestream that runs already is used and goes on; otherwise one is started for the
     * clip and ends with it.
     *
     * @param h the camera
     */
    private async makeClip(h: DeviceHandle): Promise<void> {
        const base = `${h.oid}.clip`;
        await this.runJob(h, this.clips, `${base}.recording`, `${base}.error`, 'no clip recorded', () =>
            this.recordClipOf(h),
        );
    }

    private async recordClipOf(h: DeviceHandle): Promise<void> {
        const server = this.go2rtcServer();
        const ffmpeg = this.go2rtcOpts?.ffmpeg;
        if (!server || !ffmpeg) {
            throw new Error('a clip needs ffmpeg and go2rtc, but at least one is not available on this host');
        }
        try {
            if (!this.liveSessions.has(h.sn) && !this.liveStarts.has(h.sn)) {
                this.clipStreams.add(h.sn);
                await this.startLive(h);
            }
            const session = await this.playableSession(h);
            const seconds = clampNumber(this.config.clipDurationSec, 1, 60, 10);
            this.log.info(`${h.manifest.name}: recording a clip of ${seconds} s`);
            const dir = path.join(this.dataDir(), 'clips');
            mkdirSync(dir, { recursive: true });
            const file = path.join(dir, `${h.oid}.mp4`);
            await recordClip({
                ffmpeg,
                source: server.mp4Url(h.oid),
                file,
                seconds,
                codec: session.codec,
                signal: this.clipAbort.signal,
            });
            await this.ensureFilesMeta();
            const name = `${h.oid}/clip.mp4`;
            await this.writeFileAsync(this.namespace, name, await readFile(file));
            await this.setStateAsync(`${h.oid}.clip.url`, `/files/${this.namespace}/${name}`, true);
            await this.setStateAsync(`${h.oid}.clip.path`, file, true);
            await this.setStateAsync(`${h.oid}.clip.updated`, Date.now(), true);
        } finally {
            if (this.clipStreams.has(h.sn) && !this.unloading) {
                await this.delay(500); // go2rtc still counts the ffmpeg of the clip for a moment
                const watched = await server.viewers(h.oid).catch(() => 0);
                if (this.clipStreams.delete(h.sn) && !watched) {
                    this.stopLive(h);
                }
            }
        }
    }

    // ---- the camera's own recording of an event

    private async buildRecordingObjects(h: DeviceHandle): Promise<void> {
        // the SDK offers the download only for stations it is confirmed on
        if (typeof this.capObject(h, 'camera')?.downloadRecording !== 'function') {
            return;
        }
        const base = `${h.oid}.recording`;
        await this.ensureChannel(base, 'Recording');
        await this.ensureState(`${base}.load`, {
            ...stateDef("Load the camera's recording of the last event", 'boolean', 'button'),
            read: false,
            write: true,
        });
        await this.ensureState(`${base}.loading`, stateDef('A recording is being loaded', 'boolean', 'indicator'));
        await this.ensureState(`${base}.url`, stateDef('Recording URL (ioBroker files)', 'string', 'url'));
        await this.ensureState(`${base}.path`, stateDef('Recording file on the ioBroker host', 'string', 'text'));
        await this.ensureState(`${base}.eventTime`, stateDef('When the event happened', 'number', 'value.time'));
        await this.ensureState(`${base}.updated`, stateDef('Recording loaded', 'number', 'value.time'));
        await this.ensureState(
            `${base}.error`,
            stateDef('Why the last recording was not loaded (empty when fine)', 'string', 'text'),
        );
        if (!this.recordingLoads.has(h.sn)) {
            await this.setStateAsync(`${base}.loading`, false, true);
        }
        this.writeHandlers.set(`${this.namespace}.${base}.load`, () =>
            this.runJob(h, this.recordingLoads, `${base}.loading`, `${base}.error`, 'recording not loaded', () =>
                this.loadRecording(h),
            ),
        );
    }

    private async loadRecording(h: DeviceHandle): Promise<void> {
        const last = this.lastRecording.get(h.sn);
        if (!last) {
            throw new Error('no event since the adapter started has named a recording');
        }
        const { ref } = last;
        if (!ref) {
            throw new Error(`the last event (${last.event}) names no recording: the HomeBase did not record it`);
        }
        const camera = this.capObject(h, 'camera');
        const fn = camera?.downloadRecording as (o: RecordingRef & { signal: AbortSignal }) => Promise<RecordingData>;
        const data = await fn.call(camera, { ...ref, signal: this.clipAbort.signal });
        this.log.debug(
            `${h.sn}: recording ${ref.recording}: ${data.codec ?? 'unknown codec'}, ${data.frames} pictures ` +
                `(${data.missingFrames} missing), ${Math.round(data.durationMs / 1000)} s, ${data.fps} fps`,
        );
        const dir = path.join(this.dataDir(), 'recordings');
        mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${h.oid}.mp4`);
        await writeRecording(data, { ffmpeg: this.ffmpeg(), file, signal: this.clipAbort.signal });
        await this.ensureFilesMeta();
        const name = `${h.oid}/recording.mp4`;
        await this.writeFileAsync(this.namespace, name, await readFile(file));
        await this.setStateAsync(`${h.oid}.recording.url`, `/files/${this.namespace}/${name}`, true);
        await this.setStateAsync(`${h.oid}.recording.path`, file, true);
        await this.setStateAsync(`${h.oid}.recording.eventTime`, last.time, true);
        await this.setStateAsync(`${h.oid}.recording.updated`, Date.now(), true);
    }

    // ---- announcements on the camera's speaker

    private async buildSpeakerObjects(h: DeviceHandle): Promise<void> {
        if (typeof this.capObject(h, 'camera')?.talkback !== 'function') {
            return;
        }
        const base = `${h.oid}.speaker`;
        await this.ensureChannel(base, 'Speaker');
        await this.ensureState(
            `${base}.play`,
            {
                ...stateDef('Play a sound file (path on the ioBroker host or http address)', 'string', 'text'),
                write: true,
            },
            { command: true },
        );
        await this.ensureState(`${base}.playing`, stateDef('A sound is being played', 'boolean', 'indicator'));
        await this.ensureState(
            `${base}.error`,
            stateDef('Why the last sound was not played (empty when fine)', 'string', 'text'),
        );
        if (!this.speaking.has(h.sn)) {
            await this.setStateAsync(`${base}.playing`, false, true);
        }
        const opts = this.liveOptions();
        if (opts?.talkSources) {
            await this.ensureState(
                `${base}.talkUrl`,
                stateDef('Page that sends the microphone to the camera while it is open', 'string', 'url'),
            );
            await this.setStateAsync(`${base}.talkUrl`, talkUrl(opts, h.oid), true);
        }
        this.writeHandlers.set(`${this.namespace}.${base}.play`, async val => {
            const source = String(val ?? '').trim();
            if (source) {
                await this.runJob(h, this.speaking, `${base}.playing`, `${base}.error`, 'sound not played', () =>
                    this.playSound(h, source),
                );
            }
        });
    }

    private async playSound(h: DeviceHandle, source: string): Promise<void> {
        const camera = this.capObject(h, 'camera');
        const talkback = camera?.talkback as () => Promise<TalkbackLike>;
        const { signal } = this.clipAbort;
        await announce({
            open: () => talkback.call(camera),
            sound: channels => loadSound(this.ffmpeg(), source, channels, signal),
            delay: ms => this.delay(ms),
            signal,
        });
    }

    /** A browser sends its microphone for a camera's speaker. Resolves when it has stopped doing so. */
    private async talkTo(stream: string, microphone: Readable): Promise<void> {
        const h = [...this.devices.values()].find(d => d.oid === stream);
        const camera = h && this.capObject(h, 'camera');
        const talkback = camera?.talkback as (() => Promise<TalkbackLike>) | undefined;
        // the camera is only woken up once somebody is really there
        if (h && typeof talkback === 'function' && (await firstSound(microphone)) && !this.unloading) {
            // a page opened again takes over from its predecessor, which go2rtc notices late
            const previous = this.talks.get(h.sn);
            previous?.abort.abort();
            await previous?.done;
            this.log.info(`${h.manifest.name}: a browser talks to the camera`);
            const abort = new AbortController();
            const maxSec = clampNumber(this.config.liveMaxDurationSec, 0, 86_400, 120);
            const base = `${h.oid}.speaker`;
            const done = this.runJob(h, this.speaking, `${base}.playing`, `${base}.error`, 'conversation ended', () =>
                talk({
                    ffmpeg: this.ffmpeg(),
                    microphone,
                    open: () => talkback.call(camera),
                    maxMs: maxSec * 1000,
                    signal: AbortSignal.any([this.clipAbort.signal, abort.signal]),
                    timers: this.adapterTimers(),
                }),
            );
            this.talks.set(h.sn, { abort, done });
            await done;
        }
        if (!this.unloading) {
            await untilSilent(microphone, this.adapterTimers());
        }
    }

    /** Run something a camera does once at a time, and show in its states that it runs and why it failed. */
    private async runJob(
        h: DeviceHandle,
        running: Set<string>,
        busyId: string,
        errorId: string,
        failed: string,
        job: () => Promise<void>,
    ): Promise<void> {
        if (running.has(h.sn)) {
            this.log.info(`${h.manifest.name}: ${busyId} is still true — ignored`);
            return;
        }
        running.add(h.sn);
        try {
            await this.setStateAsync(busyId, true, true);
            await this.setStateAsync(errorId, '', true);
            await job();
        } catch (e) {
            if (!this.unloading) {
                this.log.warn(`${h.manifest.name}: ${failed} (${errText(e)})`);
                await this.setStateAsync(errorId, errText(e), true);
            }
        } finally {
            running.delete(h.sn);
            if (!this.unloading) {
                await this.setStateAsync(busyId, false, true);
            }
        }
    }

    /** Wait until the camera's livestream is playable, through the second attempt of a failed start. */
    private async playableSession(h: DeviceHandle): Promise<LiveSession> {
        for (;;) {
            const session = this.liveSessions.get(h.sn);
            if (session?.active) {
                return session;
            }
            if (this.unloading || (!session && !this.liveStarts.has(h.sn))) {
                throw new Error('the livestream did not start');
            }
            await this.delay(200);
        }
    }

    // ---- livestreams that start on their own: for an event, or when a player opens the fixed address

    private async prewarm(h: DeviceHandle, eventName: string): Promise<void> {
        if (
            !this.createdObjects.has(`${h.oid}.livestream.autoStart`) ||
            (await this.getStateAsync(`${h.oid}.livestream.autoStart`))?.val !== true ||
            this.liveSessions.has(h.sn) ||
            this.liveStarts.has(h.sn)
        ) {
            return;
        }
        this.log.info(`${h.manifest.name}: ${eventName} — starting the livestream`);
        this.prewarmed.add(h.sn);
        try {
            await this.startLive(h);
        } catch (e) {
            this.prewarmed.delete(h.sn);
            throw e;
        }
    }

    private async startOnDemand(): Promise<void> {
        if (this.config.liveEnabled === false || (!this.config.liveOnDemand && !this.config.liveTalk)) {
            return;
        }
        const server = new OnDemandServer(
            stream => this.openFixedStream(stream),
            (stream, microphone) => this.talkTo(stream, microphone),
        );
        try {
            await server.listen();
            this.onDemand = server;
        } catch (e) {
            this.log.warn(`No fixed livestream addresses and no intercom: ${errText(e)}`);
        }
    }

    /** go2rtc has to run all the time to notice a player that opens a fixed address. */
    private async keepGo2rtcRunning(): Promise<void> {
        if (!this.onDemand || this.unloading) {
            return;
        }
        if (this.go2rtcCheckTimer) {
            this.clearTimeout(this.go2rtcCheckTimer);
        }
        this.go2rtcCheckTimer = this.setTimeout(() => this.bg(this.keepGo2rtcRunning()), GO2RTC_CHECK_MS);
        // a restart for a new camera must not end running streams
        if (!this.liveSessions.size && !this.liveStarts.size) {
            await this.go2rtcServer()?.ensureAll();
        }
    }

    /**
     * A player has opened the fixed address of a camera: start its stream, or join the running one.
     *
     * @param stream the camera's stream name
     * @returns the address of the camera's stream inside go2rtc, once it is playable
     */
    private async openFixedStream(stream: string): Promise<string> {
        const h = [...this.devices.values()].find(d => d.oid === stream);
        const server = this.go2rtcServer();
        const opts = this.go2rtcOpts;
        if (!h || !server || !opts || this.unloading) {
            throw new Error('this camera is not ready');
        }
        if (!this.liveSessions.has(h.sn) && !this.liveStarts.has(h.sn)) {
            // go2rtc asks again and again for a player that stays open: it must not run a battery camera down
            if (this.liveEnded.has(h.sn) && (await server.viewers(fixedStream(stream)).catch(() => 0)) !== 0) {
                throw new Error('the livestream has ended: close the player and open it again');
            }
            this.log.info(`${h.manifest.name}: a player opened the fixed address — starting the livestream`);
            try {
                await this.startLive(h);
            } catch (e) {
                this.liveEnded.add(h.sn);
                throw e;
            }
        }
        await this.playableSession(h);
        return pushUrl(opts, stream);
    }

    private stopLive(h: DeviceHandle): void {
        const pending = this.liveStarts.get(h.sn);
        if (pending) {
            pending.cancelled = true;
        }
        this.liveSessions.get(h.sn)?.stop('stopped');
    }

    private go2rtcServer(): Go2rtcServer | undefined {
        if (!this.go2rtc) {
            const opts = this.liveOptions();
            if (!opts) {
                return undefined;
            }
            this.go2rtc = new Go2rtcServer(opts, {
                debug: m => this.log.debug(m),
                info: m => this.log.info(m),
                warn: m => this.log.warn(m),
            });
            this.bg(this.registerUsedPorts(opts));
            // fetch the program now, so the first livestream does not have to wait for it
            opts.binary().catch(e => this.log.warn(`${errText(e)} — the next livestream start tries again`));
        }
        return this.go2rtc;
    }

    /**
     * Declares go2rtc's listening ports in js-controller's used-resources registry (`common.declareUsedResources`).
     * Older controllers lack the API; a failed registration never stops the adapter.
     */
    private async registerUsedPorts(opts: Go2rtcOptions): Promise<void> {
        const self = this as unknown as {
            registerUsedResource?: (type: string, data: Record<string, unknown>) => Promise<void>;
        };
        if (
            typeof self.registerUsedResource !== 'function' ||
            !this.supportsFeature('CONTROLLER_USED_RESOURCES' as ioBroker.SupportedFeature)
        ) {
            return;
        }
        for (const { type, data } of usedPorts(opts)) {
            try {
                await self.registerUsedResource(type, data);
            } catch (e) {
                // the host refuses or does not answer; the other ports would fare the same
                this.log.debug(`Cannot register ${type} ${data.port} as used: ${errText(e)}`);
                return;
            }
        }
    }

    /** `info.available` and its inverted counterpart `info.unreachable` (indicator.maintenance.unreach). */
    private async setAvailable(h: DeviceHandle, available: boolean): Promise<void> {
        await this.setStateAsync(`${h.oid}.info.available`, available, true);
        await this.setStateAsync(`${h.oid}.info.unreachable`, !available, true);
    }

    private async setLiveStates(h: DeviceHandle, urls: { url: string; rtsp: string } | undefined): Promise<void> {
        const base = `${h.oid}.livestream`;
        await this.setStateAsync(`${base}.url`, urls?.url ?? '', true);
        await this.setStateAsync(`${base}.rtsp`, urls?.rtsp ?? '', true);
        await this.setStateAsync(`${base}.active`, !!urls, true);
    }

    private async setLiveError(h: DeviceHandle, message: string): Promise<void> {
        // setStateChanged: clearing an already empty error must not produce an update a visualisation could
        // take for a new failure
        await this.setStateChangedAsync(`${h.oid}.livestream.error`, message, true);
    }

    /**
     * Start a camera's livestream.
     *
     * @param h the camera
     * @param followUp set when the adapter starts the stream again on its own
     */
    private async startLive(h: DeviceHandle, followUp?: LiveFollowUp): Promise<void> {
        if (this.liveSessions.has(h.sn) || this.liveStarts.has(h.sn)) {
            this.log.info(`${h.manifest.name}: livestream already running`);
            return;
        }
        const pending: PendingStart = { cancelled: false };
        this.liveEnded.delete(h.sn);
        this.liveStarts.set(h.sn, pending);
        if (this.go2rtcIdleTimer) {
            this.clearTimeout(this.go2rtcIdleTimer);
            this.go2rtcIdleTimer = undefined;
        }
        try {
            if (followUp) {
                await this.delay(followUp.delayMs);
            }
            if (!pending.cancelled) {
                await this.startLiveSession(h, pending, followUp);
            }
        } catch (e) {
            await this.setLiveError(h, errText(e));
            throw e;
        } finally {
            this.liveStarts.delete(h.sn);
            this.watchGo2rtcIdle();
        }
    }

    /** End go2rtc when no livestream runs for a while: it was seen to keep using CPU after its streams had ended. */
    private watchGo2rtcIdle(): void {
        // with fixed addresses go2rtc waits for players all the time
        if (this.onDemand || this.unloading || this.liveSessions.size || this.liveStarts.size || this.go2rtcIdleTimer) {
            return;
        }
        this.go2rtcIdleTimer = this.setTimeout(() => {
            this.go2rtcIdleTimer = undefined;
            if (this.go2rtc?.running) {
                this.log.debug('No livestream is running — stopping go2rtc');
                this.bg(this.go2rtc.stop());
            }
        }, GO2RTC_IDLE_MS);
    }

    private async startLiveSession(h: DeviceHandle, pending: PendingStart, followUp?: LiveFollowUp): Promise<void> {
        const server = this.go2rtcServer();
        const opts = this.go2rtcOpts;
        if (!server || !opts) {
            throw new Error('livestream needs ffmpeg and go2rtc, but at least one is not available on this host');
        }
        const camera = this.capObject(h, 'camera');
        const live = camera?.live;
        if (typeof live !== 'function') {
            throw new Error('this camera offers no livestream');
        }
        const stream = h.oid;
        await this.setLiveError(h, '');
        await server.ensure(stream);
        if (pending.cancelled) {
            return;
        }
        this.log.info(`${h.manifest.name}: starting livestream`);
        let consumer: LiveConsumerLike;
        try {
            consumer = await (live as () => Promise<LiveConsumerLike>).call(camera);
        } catch (e) {
            await this.setLiveStates(h, undefined);
            throw new Error(`camera did not start streaming: ${errText(e)}`);
        }
        if (pending.cancelled) {
            consumer.stop();
            this.log.info(`${h.manifest.name}: livestream stopped before it started`);
            return;
        }
        const maxSec = clampNumber(this.config.liveMaxDurationSec, 0, 86_400, 120);
        const until = followUp?.until ?? (maxSec ? Date.now() + maxSec * 1000 : undefined);
        const reopened = followUp?.reopened ?? 0;
        let snapshotTimer: ioBroker.Timeout | undefined;
        let playable = false;
        const startedAt = Date.now();
        // the SDK keeps a stream for 8 s after it was left: this start may have taken over one that is about to end
        const tookOver = !followUp && startedAt - (this.liveEndedAt.get(h.sn) ?? 0) < LIVE_REOPEN_MS;
        const session = new LiveSession(consumer, {
            stream,
            ffmpeg: opts.ffmpeg,
            target: pushUrl(opts, stream),
            maxDurationMs: until ? Math.min(Math.max(until - Date.now(), 1), MAX_TIMER_MS) : 0,
            audio: this.config.liveAudio !== false,
            idleMs: clampNumber(this.config.liveIdleSec, 0, 3600, 20) * 1000,
            // a clip needs the stream as well
            viewers: () => (this.clips.has(h.sn) ? Promise.resolve(undefined) : server.viewers(stream)),
            unwatchedMs: () =>
                this.prewarmed.has(h.sn) ? clampNumber(this.config.livePrewarmSec, 5, 3600, 60) * 1000 : undefined,
            stallMs: reopened < LIVE_REOPEN_MAX ? undefined : LIVE_LAST_STALL_MS,
            audioProfile: this.audioProfiles.get(h.sn),
            onAudioProfile: p => {
                if (p) {
                    this.audioProfiles.set(h.sn, p);
                } else {
                    this.audioProfiles.delete(h.sn);
                }
            },
            log: { debug: m => this.log.debug(m), info: m => this.log.info(m), warn: m => this.log.warn(m) },
            timers: this.adapterTimers(),
            // only report the stream once go2rtc really has it, so a player opened on `active` never finds it empty
            ready: () => server.hasProducer(stream),
            onActive: () => {
                playable = true;
                const urls = playerUrls(opts, stream);
                this.log.info(`${h.manifest.name}: livestream running — ${urls.url}`);
                this.bg(this.setLiveStates(h, urls));
                if (this.config.liveSnapshot !== false) {
                    // A still from the running stream: a fresh tile picture without waking the camera again.
                    snapshotTimer = this.setTimeout(() => {
                        void server
                            .frame(stream)
                            .then(jpg => (jpg.length ? this.writeSnapshot(h, jpg) : undefined))
                            .catch(e => this.log.debug(`No frame from go2rtc for ${h.sn}: ${errText(e)}`));
                    }, 4000);
                }
            },
            onEnded: (reason, retryable, stalled) => {
                const retries = followUp?.retries ?? 0;
                const tryAgain =
                    retries < LIVE_RETRY_MS.length && (!retries || Date.now() - startedAt < LIVE_QUICK_FAILURE_MS);
                if (snapshotTimer) {
                    this.clearTimeout(snapshotTimer);
                }
                if (this.liveSessions.get(h.sn) === session) {
                    this.liveSessions.delete(h.sn);
                }
                this.liveEndedAt.set(h.sn, Date.now());
                this.bg(this.setLiveStates(h, undefined));
                if (playable && stalled && !this.unloading) {
                    if (reopened < LIVE_REOPEN_MAX && (!until || until - Date.now() > 2 * LIVE_REOPEN_MS)) {
                        this.log.info(`${h.manifest.name}: livestream stalled (${reason}) — opening it again`);
                        this.bg(
                            this.startLive(h, {
                                retries: 0,
                                delayMs: LIVE_REOPEN_MS,
                                reopened: reopened + 1,
                                until,
                            }),
                        );
                    } else {
                        this.log.warn(`${h.manifest.name}: livestream ended (${reason})`);
                        this.bg(this.setLiveError(h, reason));
                    }
                } else if (
                    playable &&
                    reason === CAMERA_STOPPED &&
                    tookOver &&
                    Date.now() - startedAt < LIVE_TAKEOVER_MS &&
                    !this.unloading
                ) {
                    this.log.info(`${h.manifest.name}: the livestream taken over has ended — starting a new one`);
                    this.bg(this.startLive(h, { retries: 0, delayMs: LIVE_RETRY_MS[0], reopened, until }));
                } else if (playable || reason === 'stopped' || reason === 'adapter stopping') {
                    this.log.info(`${h.manifest.name}: livestream ended (${reason})`);
                } else if (retryable && tryAgain && !this.unloading) {
                    this.log.info(`${h.manifest.name}: livestream did not start (${reason}) — trying again`);
                    this.bg(
                        this.startLive(h, {
                            retries: retries + 1,
                            delayMs: stalled ? LIVE_REOPEN_MS : LIVE_RETRY_MS[retries],
                            reopened,
                            until: followUp?.until,
                        }),
                    );
                } else {
                    // never became playable: a failed start — tell the user (and visualisations) why
                    this.log.warn(`${h.manifest.name}: livestream could not be started (${reason})`);
                    this.bg(this.setLiveError(h, reason));
                }
                if (!this.liveStarts.has(h.sn)) {
                    // it is over, not just being started again
                    this.prewarmed.delete(h.sn);
                    if (this.onDemand && reason !== UNWATCHED && reason !== 'stopped') {
                        this.liveEnded.add(h.sn);
                    }
                }
                this.watchGo2rtcIdle();
            },
        });
        this.liveSessions.set(h.sn, session);
    }

    private filesMetaReady = false;
    private async ensureFilesMeta(): Promise<void> {
        if (this.filesMetaReady) {
            return;
        }
        await this.setForeignObjectNotExistsAsync(this.namespace, {
            type: 'meta',
            common: { name: 'eufy snapshots', type: 'meta.user' },
            native: {},
        });
        this.filesMetaReady = true;
    }

    // ----------------------------------------------------------------------------------------------------
    // Reads and writes through the SDK
    // ----------------------------------------------------------------------------------------------------

    /** `dev[accessor]()` — the capability object, re-fetched each time because a re-bind replaces it. */
    private capObject(h: DeviceHandle, accessor: string): Record<string, unknown> | undefined {
        const fn = (h.dev as unknown as Record<string, unknown>)[accessor];
        if (typeof fn !== 'function') {
            return undefined;
        }
        try {
            return (fn as () => Record<string, unknown> | undefined).call(h.dev) ?? undefined;
        } catch {
            return undefined;
        }
    }

    private readGetter(h: DeviceHandle, capAccessor: string, readAccessor: string): unknown {
        try {
            return this.capObject(h, capAccessor)?.[readAccessor];
        } catch (e) {
            this.log.debug(`read ${h.sn} ${capAccessor}.${readAccessor} failed: ${errText(e)}`);
            return undefined;
        }
    }

    private refreshAll(h: DeviceHandle): void {
        for (const t of [...h.properties.values()].flat()) {
            const v = this.readGetter(h, t.capAccessor, t.readAccessor);
            if (v !== undefined) {
                this.bg(this.setStateAsync(t.id, toStateValue(v, t.codec, t.type), true));
            }
        }
    }

    private async callAction(h: DeviceHandle, capAccessor: string, name: string, args: unknown[]): Promise<void> {
        const obj = this.capObject(h, capAccessor);
        const fn = obj?.[name];
        if (typeof fn !== 'function') {
            throw new Error(`${capAccessor}.${name} is not available on ${h.sn}`);
        }
        this.log.debug(`${h.sn}: ${capAccessor}.${name}(${args.map(a => JSON.stringify(a)).join(', ')})`);
        const call = async (): Promise<unknown> => await (fn as (...a: unknown[]) => unknown).apply(obj, args);
        await (capAccessor === 'ptz' ? this.repeatIfClosed(h, call) : call());
    }

    /** Write a read value: the stateful action bound to it, else its setter, else the flat property writer. */
    private async writeRead(
        h: DeviceHandle,
        cap: CapabilityDescriptorLike,
        r: ReadDescriptorLike,
        value: unknown,
        actionName?: string,
    ): Promise<void> {
        const capAccessor = cap.accessor!;
        if (actionName) {
            return this.callAction(h, capAccessor, actionName, [value]);
        }
        const setter = `set${r.accessor.charAt(0).toUpperCase()}${r.accessor.slice(1)}`;
        if (typeof this.capObject(h, capAccessor)?.[setter] === 'function') {
            return this.callAction(h, capAccessor, setter, [value]);
        }
        if (!this.eufy) {
            throw new Error('not connected');
        }
        if (typeof value !== 'boolean' && typeof value !== 'number' && typeof value !== 'string') {
            throw new Error(`unsupported value for ${r.property}: ${JSON.stringify(value)}`);
        }
        await this.eufy.setProperty(h.sn, r.property, value);
    }

    // ----------------------------------------------------------------------------------------------------
    // ioBroker inputs
    // ----------------------------------------------------------------------------------------------------

    private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
        if (!state || state.ack) {
            return;
        }
        const local = id.slice(this.namespace.length + 1);
        try {
            switch (local) {
                case 'auth.verifyCode':
                    if (state.val) {
                        await this.submitVerifyCode(String(state.val));
                        await this.setStateAsync(local, '', true);
                    }
                    return;
                case 'auth.captchaAnswer':
                    if (state.val) {
                        await this.solveCaptcha(String(state.val));
                        await this.setStateAsync(local, '', true);
                    }
                    return;
                case 'auth.relogin':
                    await this.relogin();
                    return;
            }

            const handler = this.writeHandlers.get(id);
            if (!handler) {
                return;
            }
            if (!this.devicesLoaded) {
                this.log.warn(`Cannot write ${local}: not connected to eufy`);
                return;
            }
            if (local.endsWith('.livestream.start') || local.endsWith('.livestream.stop')) {
                // visualisations open and close streams on their own: say who did it
                this.log.info(`${local} requested by ${state.from || 'unknown'}`);
            }
            await handler(state.val);
            const obj = await this.getObjectAsync(local);
            const common = obj?.common as ioBroker.StateCommon | undefined;
            const native = (obj?.native ?? {}) as { action?: string; command?: boolean };
            if (common?.role?.startsWith('button')) {
                await this.setStateAsync(local, false, true);
            } else if (native.action || native.command || !common?.read) {
                // command state: acknowledge what was sent (the state keeps the last command)
                await this.setStateAsync(local, state.val, true);
            }
            // readable device values are acknowledged by the device echo (propertyChanged)
        } catch (e) {
            // never log a verification code or captcha answer
            const shown = local.startsWith('auth.') ? '***' : JSON.stringify(state.val);
            this.log.warn(`Writing ${local} = ${shown} failed: ${errText(e)}`);
        }
    }

    private deviceFor(sn: unknown): DeviceHandle {
        const h = typeof sn === 'string' ? this.devices.get(sn) : undefined;
        if (!h) {
            throw new Error(`unknown device ${String(sn)}`);
        }
        return h;
    }

    private async onMessage(obj: ioBroker.Message): Promise<void> {
        if (!obj?.command) {
            return;
        }
        const msg = (obj.message ?? {}) as Record<string, unknown>;
        const reply = (res: unknown): void => {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, res, obj.callback);
            }
        };
        try {
            switch (obj.command) {
                case 'verifyCode': {
                    const code = str(msg.code).trim();
                    if (!code) {
                        return reply({ error: 'Please enter the verification code first.' });
                    }
                    const status = await this.submitVerifyCode(code);
                    return reply(
                        status === 'ok'
                            ? { result: 'Logged in successfully.' }
                            : { error: `Login not finished yet: ${status}` },
                    );
                }
                case 'captcha': {
                    const answer = str(msg.answer).trim();
                    if (!answer) {
                        return reply({ error: 'Please enter the captcha characters first.' });
                    }
                    const status = await this.solveCaptcha(answer);
                    return reply(
                        status === 'ok'
                            ? { result: 'Logged in successfully.' }
                            : { error: `Login not finished yet: ${status}` },
                    );
                }
                case 'relogin':
                    await this.relogin();
                    return reply({ result: 'Login restarted — check the login status.' });
                case 'loginStatus': {
                    const status = await this.getStateAsync('info.loginStatus');
                    const message = await this.getStateAsync('info.loginMessage');
                    // textSendTo renders the reply as plain text.
                    return reply(`${String(status?.val ?? 'unknown')}: ${String(message?.val ?? '')}`);
                }
                case 'captchaImage': {
                    // imageSendTo in jsonConfig renders the reply directly as <img src>.
                    const img = await this.getStateAsync('info.captchaImage');
                    return reply(String(img?.val ?? ''));
                }
                case 'listActions': {
                    // What callAction can reach on a device: described and undescribed actions per capability.
                    const h = this.deviceFor(msg.sn);
                    return reply({
                        result: Object.fromEntries(
                            h.manifest.details
                                .filter(c => c.accessor && (c.actions.length || c.undescribedActions.length))
                                .map(c => [
                                    c.accessor,
                                    {
                                        described: c.actions.map(a => ({ name: a.name, form: a.form, args: a.args })),
                                        undescribed: c.undescribedActions,
                                    },
                                ]),
                        ),
                    });
                }
                case 'callAction': {
                    // Any action of a capability, including those the SDK does not describe (ptz.rotate,
                    // ptz.preset.list, doorbell.quickResponses, smartLight.setEffect …). Args are positional.
                    const h = this.deviceFor(msg.sn);
                    const capability = str(msg.capability);
                    const action = str(msg.action);
                    const allowed = h.manifest.details.find(c => c.accessor === capability);
                    const root = action.split('.')[0];
                    if (
                        !allowed ||
                        ![...allowed.actions.map(a => a.name), ...allowed.undescribedActions].includes(root)
                    ) {
                        return reply({ error: `${capability}.${root} is not an action of ${h.sn} (see listActions)` });
                    }
                    const args = Array.isArray(msg.args)
                        ? (msg.args as unknown[])
                        : msg.args === undefined
                          ? []
                          : [msg.args];
                    const result = await this.callPath(h, capability, action, args);
                    return reply({ result: toJsonSafe(result) });
                }
                default:
                    return reply({ error: `Unknown command ${obj.command}` });
            }
        } catch (e) {
            reply({ error: errText(e) });
        }
    }

    // ----------------------------------------------------------------------------------------------------
    // Object helpers
    // ----------------------------------------------------------------------------------------------------

    private async ensureChannel(id: string, name: string): Promise<void> {
        if (this.createdObjects.has(id)) {
            return;
        }
        await this.extendObjectAsync(id, { type: 'channel', common: { name }, native: {} });
        this.createdObjects.add(id);
    }

    private async ensureState(id: string, common: StateCommon, native: Record<string, unknown> = {}): Promise<void> {
        const clean = Object.fromEntries(Object.entries(common).filter(([, v]) => v !== undefined));
        await this.extendObjectAsync(id, {
            type: 'state',
            common: clean as unknown as ioBroker.StateCommon,
            native: JSON.parse(JSON.stringify(native)) as Record<string, unknown>,
        });
        this.createdObjects.add(id);
    }
}

function stateDef(name: string, type: ioBroker.CommonType, role: string): StateCommon {
    return { name, type, role, read: true, write: false };
}

function eventRole(eventName: string): string {
    if (eventName === 'motion') {
        return 'sensor.motion';
    }
    if (eventName === 'doorbellPress') {
        return 'sensor';
    }
    if (eventName === 'alarm' || eventName === 'lockAlarm') {
        return 'sensor.alarm';
    }
    return 'indicator';
}

/** Make an SDK return value fit a sendTo reply: Buffers become base64, functions are dropped. */
function toJsonSafe(v: unknown): unknown {
    if (v === undefined || v === null) {
        return null;
    }
    return JSON.parse(
        JSON.stringify(v, (_k, x: unknown) => {
            if (typeof x === 'function') {
                return undefined;
            }
            if (typeof x === 'bigint') {
                return Number(x);
            }
            if (
                x &&
                typeof x === 'object' &&
                (x as { type?: string }).type === 'Buffer' &&
                Array.isArray((x as { data?: unknown }).data)
            ) {
                return Buffer.from((x as { data: number[] }).data).toString('base64');
            }
            return x;
        }),
    ) as unknown;
}

/** A message field as trimmed-later string; anything that is not a primitive counts as empty. */
function str(v: unknown): string {
    return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
}

/** Path of the ffmpeg binary installed by `ffmpeg-static`, or null on a platform it has no binary for. */
function bundledFfmpeg(): string | null {
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const p: unknown = require('ffmpeg-static');
        return typeof p === 'string' ? p : null;
    } catch {
        return null;
    }
}

/** Clamp a configured number into [min, max]; anything unparsable becomes `fallback`. */
export function clampNumber(v: unknown, min: number, max: number, fallback: number): number {
    const n = Number(v);
    if (!Number.isFinite(n)) {
        return fallback;
    }
    return Math.min(max, Math.max(min, n));
}

function errText(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}

function fmt(m: string, a: unknown[]): string {
    if (!a.length) {
        return m;
    }
    const part = (x: unknown): string => {
        if (x instanceof Error) {
            return x.message;
        }
        if (typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean' || typeof x === 'bigint') {
            return String(x);
        }
        if (x === undefined || x === null || typeof x === 'symbol' || typeof x === 'function') {
            return String(x);
        }
        try {
            return JSON.stringify(x);
        } catch {
            return Object.prototype.toString.call(x);
        }
    };
    return `${m} ${a.map(part).join(' ')}`;
}

if (require.main !== module) {
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new EufyNext(options);
} else {
    (() => new EufyNext())();
}
