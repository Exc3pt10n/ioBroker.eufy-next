/** Plays a browser's microphone on a camera's speaker while somebody talks. */
import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { TalkbackLike } from './announce';
import { type TimerApi, nodeTimers } from './livestream';

/** How go2rtc hands over the microphone (`#audio=`), 16 bit mono. */
export const MICROPHONE_RATE = 16_000;
/** A microphone never pauses, not even in silence: without data the browser is gone. */
const SILENT_MS = 3000;
/** Time for what was said last to reach the speaker. */
const LAST_WORDS_MS = 1000;

/** ffmpeg arguments that turn the microphone into what camera speakers play, without collecting sound first. */
export function microphoneArgs(channels: number): string[] {
    return [
        '-hide_banner',
        '-loglevel',
        'error',
        '-probesize',
        '32',
        '-analyzeduration',
        '0',
        '-f',
        's16le',
        '-ar',
        String(MICROPHONE_RATE),
        '-ac',
        '1',
        '-i',
        'pipe:0',
        '-ac',
        String(channels),
        '-c:a',
        'aac',
        '-b:a',
        '32k',
        '-f',
        'adts',
        '-flush_packets',
        '1',
        'pipe:1',
    ];
}

/** Wait for the first sound of a microphone; false when it ends without any. */
export function firstSound(microphone: Readable): Promise<boolean> {
    return new Promise(resolve => {
        microphone.once('data', () => resolve(true));
        microphone.once('close', () => resolve(false));
        microphone.on('error', () => resolve(false));
    });
}

/**
 * Wait until nobody uses the microphone any more. go2rtc starts its source again as long as the page is open, so an
 * answer before that would begin the next conversation by itself and keep a battery camera awake.
 */
export async function untilSilent(microphone: Readable, timers: TimerApi = nodeTimers): Promise<void> {
    const watch = watchSilence(microphone, timers);
    microphone.resume();
    await watch.silent;
    watch.stop();
}

/** Tells when a microphone has ended or has sent nothing for a while. */
function watchSilence(microphone: Readable, timers: TimerApi): { silent: Promise<void>; stop: () => void } {
    let end: () => void = () => undefined;
    const silent = new Promise<void>(resolve => (end = resolve));
    let timer = timers.set(end, SILENT_MS);
    const heard = (): void => {
        timers.clear(timer);
        timer = timers.set(end, SILENT_MS);
    };
    const events = ['end', 'close', 'error'] as const;
    microphone.on('data', heard);
    events.forEach(e => microphone.on(e, end));
    if (microphone.destroyed || microphone.readableEnded) {
        end();
    }
    return {
        silent,
        stop: () => {
            timers.clear(timer);
            microphone.off('data', heard);
            // errors stay handled: one after this must not end the adapter
            (['end', 'close'] as const).forEach(e => microphone.off(e, end));
        },
    };
}

export interface TalkOptions {
    ffmpeg: string;
    /** The microphone, as raw sound. */
    microphone: Readable;
    /** Opens the camera's speaker. */
    open: () => Promise<TalkbackLike>;
    /** The conversation ends after this time; 0 = never. */
    maxMs: number;
    signal: AbortSignal;
    timers?: TimerApi;
}

/** Play the microphone until it ends; rejects when the camera does not take the sound. */
export async function talk(o: TalkOptions): Promise<void> {
    const timers = o.timers ?? nodeTimers;
    const { microphone } = o;
    const startedAt = Date.now();
    // what is said before the camera listens is lost: played late, it would delay everything after it
    microphone.resume();
    const speaker = await o.open();
    const watch = watchSilence(microphone, timers);
    let failure: Error | undefined;
    let limit: unknown;
    let ffmpeg: ReturnType<typeof spawn> | undefined;
    speaker.on('error', e => (failure ??= e));
    speaker.on('budget', n => n.extend());
    try {
        if (speaker.codec !== 'aac-lc') {
            throw new Error(`the camera's speaker needs ${speaker.codec}, which ffmpeg cannot produce`);
        }
        const proc = spawn(o.ffmpeg, microphoneArgs(speaker.channels), { stdio: ['pipe', 'pipe', 'ignore'] });
        ffmpeg = proc;
        await new Promise<void>(resolve => {
            const end = (): void => resolve();
            if (o.maxMs) {
                limit = timers.set(end, Math.max(o.maxMs - (Date.now() - startedAt), 1));
            }
            void watch.silent.then(end);
            speaker.on('stop', end);
            o.signal.addEventListener('abort', end, { once: true });
            proc.on('error', e => {
                failure ??= e;
                end();
            });
            proc.on('exit', end);
            proc.stdin.on('error', end);
            microphone.pipe(proc.stdin);
            proc.stdout.pipe(speaker.writable()).on('error', end);
            if (o.signal.aborted) {
                end();
            }
        });
        if (!o.signal.aborted) {
            await new Promise<void>(resolve => timers.set(resolve, LAST_WORDS_MS));
        }
    } finally {
        microphone.unpipe();
        watch.stop();
        if (limit !== undefined) {
            timers.clear(limit);
        }
        ffmpeg?.kill('SIGKILL');
        await speaker.stop().catch(() => undefined);
    }
    if (failure) {
        throw failure;
    }
}
