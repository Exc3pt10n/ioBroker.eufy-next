/**
 * Saves a few seconds of a running livestream as an MP4 file. go2rtc's MP4 stream starts with a keyframe, so the clip has
 * a picture from the beginning (RTSP starts anywhere, and with 4 s between keyframes a short clip had none). It is
 * received here first: ffmpeg reading it directly waits for far more data than a slow camera sends. ffmpeg then copies it
 * into a file that players and messengers can open (index at the start, no re-encoding).
 */
import { execFile } from 'node:child_process';
import { open, rename, rm } from 'node:fs/promises';

export interface ClipOptions {
    ffmpeg: string;
    /** go2rtc's MP4 stream of the camera. */
    source: string;
    /** Where the finished file goes; an older one stays until the new one is complete. */
    file: string;
    seconds: number;
    codec: 'h264' | 'h265' | undefined;
    signal?: AbortSignal;
}

/** How long to wait for the first keyframe, on top of the length of the clip. */
const KEYFRAME_WAIT_MS = 20_000;
/** Received beyond the length of the clip, so that ffmpeg can cut it to the exact length. */
const MARGIN_MS = 500;
/** ffmpeg only copies a file here. */
const COPY_TIMEOUT_MS = 30_000;

export function clipArgs(o: Pick<ClipOptions, 'seconds' | 'codec'>, input: string, target: string): string[] {
    return [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        input,
        '-t',
        String(o.seconds),
        '-c',
        'copy',
        // Apple players only open H.265 under this name
        ...(o.codec === 'h265' ? ['-tag:v', 'hvc1'] : []),
        '-movflags',
        '+faststart',
        '-f',
        'mp4',
        target,
    ];
}

/** Write the stream to `target` from its first picture on, for the length of the clip or until the stream ends. */
async function receive(o: ClipOptions, target: string): Promise<void> {
    const timeout = AbortSignal.timeout(KEYFRAME_WAIT_MS + o.seconds * 1000);
    const res = await fetch(o.source, { signal: o.signal ? AbortSignal.any([o.signal, timeout]) : timeout });
    if (!res.ok || !res.body) {
        throw new Error(`go2rtc sent no clip (HTTP ${res.status})`);
    }
    const file = await open(target, 'w');
    let until: number | undefined;
    try {
        // leaving the loop closes the connection
        for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
            await file.write(chunk);
            // the header comes first; the first fragment ("moof") carries the first picture
            if (until === undefined && Buffer.from(chunk).includes('moof')) {
                until = Date.now() + o.seconds * 1000 + MARGIN_MS;
            }
            if (until !== undefined && Date.now() >= until) {
                break;
            }
        }
    } catch (e) {
        if (timeout.aborted) {
            throw new Error('the camera sent no picture in time');
        }
        throw e;
    } finally {
        await file.close();
    }
    if (until === undefined) {
        throw new Error('the livestream ended before the first picture');
    }
}

/** Record the clip; rejects when nothing was recorded or ffmpeg fails. */
export async function recordClip(o: ClipOptions): Promise<void> {
    const raw = `${o.file}.raw`;
    const part = `${o.file}.part`;
    try {
        await receive(o, raw);
        await new Promise<void>((resolve, reject) => {
            execFile(
                o.ffmpeg,
                clipArgs(o, raw, part),
                { timeout: COPY_TIMEOUT_MS, killSignal: 'SIGKILL', signal: o.signal },
                (error, _stdout, stderr) =>
                    error ? reject(new Error(`ffmpeg: ${stderr.trim().slice(-300) || error.message}`)) : resolve(),
            );
        });
        await rename(part, o.file);
    } finally {
        await rm(raw, { force: true });
        await rm(part, { force: true });
    }
}
