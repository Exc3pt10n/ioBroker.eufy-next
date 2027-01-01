/** Plays a sound file on a camera's speaker through the SDK's talkback. */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import type { Writable } from 'node:stream';

/** Longer announcements are cut: a battery camera stays awake while it speaks. */
const MAX_SECONDS = 60;
/** Time for the camera to open its speaker, on top of the length of the sound. */
const MARGIN_MS = 30_000;
/** One AAC frame holds 1024 samples at 16 kHz. */
const FRAME_MS = 64;

type TalkOn = ((event: 'finished' | 'stop', l: () => void) => unknown) &
    ((event: 'error', l: (e: Error) => void) => unknown) &
    ((event: 'budget', l: (n: { extend: (ms?: number) => void }) => void) => unknown);

/** Structural subset of the SDK's `TalkbackHandle`. */
export interface TalkbackLike {
    readonly codec: string;
    readonly channels: number;
    writable: () => Writable;
    stop: () => Promise<void>;
    on: TalkOn;
}

/** ffmpeg arguments that turn any sound into what camera speakers play: AAC-LC at 16 kHz in ADTS frames. */
export function soundArgs(source: string, channels: number): string[] {
    const web = /^https?:\/\//i.test(source);
    return [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        // a playlist must not lead from one kind of source to the other
        '-protocol_whitelist',
        web ? 'http,https,tcp,tls,crypto' : 'file',
        '-i',
        web ? source : `file:${source}`,
        '-t',
        String(MAX_SECONDS),
        '-vn',
        '-ar',
        '16000',
        '-ac',
        String(channels),
        '-c:a',
        'aac',
        '-b:a',
        '32k',
        '-f',
        'adts',
        'pipe:1',
    ];
}

/** Read and convert a sound file (absolute path on this host) or an http(s) address. */
export function loadSound(ffmpeg: string, source: string, channels: number, signal?: AbortSignal): Promise<Buffer> {
    if (!/^https?:\/\//i.test(source) && !(path.isAbsolute(source) && existsSync(source))) {
        return Promise.reject(new Error(`${source} is neither an existing file (full path) nor an http(s) address`));
    }
    return new Promise((resolve, reject) => {
        execFile(
            ffmpeg,
            soundArgs(source, channels),
            { encoding: 'buffer', timeout: 30_000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024, signal },
            (error, stdout, stderr) => {
                if (error) {
                    reject(new Error(`ffmpeg: ${stderr.toString().trim().slice(-300) || error.message}`));
                } else if (!stdout.length) {
                    reject(new Error(`${source} holds no sound`));
                } else {
                    resolve(stdout);
                }
            },
        );
    });
}

/** Length of an ADTS sound in ms. */
export function soundMs(adts: Buffer): number {
    let frames = 0;
    for (let i = 0; i + 7 <= adts.length; frames++) {
        const length = ((adts[i + 3] & 3) << 11) | (adts[i + 4] << 3) | (adts[i + 5] >> 5);
        if (length < 7) {
            break;
        }
        i += length;
    }
    return frames * FRAME_MS;
}

export interface AnnounceOptions {
    /** Opens the camera's speaker. */
    open: () => Promise<TalkbackLike>;
    /** The sound for a number of channels. */
    sound: (channels: number) => Promise<Buffer>;
    delay: (ms: number) => Promise<unknown>;
    signal: AbortSignal;
}

/** Play a sound; resolves when the camera has received all of it. */
export async function announce(o: AnnounceOptions): Promise<void> {
    // before the camera is woken up: the source may not be readable at all
    const mono = await o.sound(1);
    const talk = await o.open();
    let failure: Error | undefined;
    const ended = new Promise<boolean>(resolve => {
        talk.on('finished', () => resolve(true));
        talk.on('stop', () => resolve(false));
        o.signal.addEventListener('abort', () => resolve(false), { once: true });
    });
    talk.on('error', e => (failure ??= e));
    talk.on('budget', n => n.extend());
    try {
        if (talk.codec !== 'aac-lc') {
            throw new Error(`the camera's speaker needs ${talk.codec}, which ffmpeg cannot produce`);
        }
        const sound = talk.channels === 1 ? mono : await o.sound(talk.channels);
        talk.writable().end(sound);
        const finished = await Promise.race([ended, o.delay(soundMs(sound) + MARGIN_MS).then(() => false)]);
        if (finished) {
            await o.delay(500); // the last frames are still on their way to the speaker
        } else {
            failure ??= new Error('the camera closed the connection before the end');
        }
    } finally {
        await talk.stop().catch(() => undefined);
    }
    if (failure) {
        throw failure;
    }
}
