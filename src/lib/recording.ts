/** The recording a camera makes of an event by itself, from the storage of its HomeBase, as an MP4 file. */
import { execFile } from 'node:child_process';
import { rename, rm, writeFile } from 'node:fs/promises';

/** What the SDK's `camera.downloadRecording` takes. */
export interface RecordingRef {
    recording: string;
    cipherId: number;
    storagePath?: string;
}

/** Structural copy of the SDK's `RecordingDownload`. */
export interface RecordingData {
    video: Buffer;
    codec?: string;
    audio?: Buffer;
    frames: number;
    missingFrames: number;
    durationMs: number;
    fps: number;
}

/** Folder of one event on a HomeBase 3; the recording and the event's picture lie side by side in it. */
const HOMEBASE3_FOLDER = /^(\/zx\/(?:emmcdata|hdd_data\d{1,2})\/Camera\d{2}\/\d{6}\/(\d{14})\/)/;
/** A recording of a HomeBase 2 or a camera with its own storage. */
const DAT_FILE = /(?:^|\/)((?:h26[45]_)?\d{14})\.dat$/;

/** Which recording belongs to an event, from the paths it names; undefined when it names none. */
export function recordingOf(event: Record<string, unknown>): RecordingRef | undefined {
    const cipherId = typeof event.cipher === 'number' ? event.cipher : 0;
    for (const file of [event.file_path, event.pic_filepath, event.cover_path]) {
        if (typeof file !== 'string') {
            continue;
        }
        const folder = HOMEBASE3_FOLDER.exec(file);
        if (folder) {
            return { recording: folder[2], cipherId, storagePath: `${folder[1]}${folder[2]}.zxvideo` };
        }
        const dat = DAT_FILE.exec(file);
        if (dat) {
            return { recording: dat[1], cipherId };
        }
    }
    return undefined;
}

/** ffmpeg arguments that put the recording's raw video and sound into an MP4 file, without re-encoding. */
export function recordingArgs(
    data: Pick<RecordingData, 'codec' | 'fps'>,
    video: string,
    audio: string | undefined,
    target: string,
): string[] {
    const hevc = data.codec === 'h265';
    return [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        // raw video has no timestamps: the frame rate gives them
        '-framerate',
        String(data.fps > 0 ? data.fps : 15),
        '-f',
        hevc ? 'hevc' : 'h264',
        '-i',
        video,
        ...(audio ? ['-f', 'aac', '-i', audio] : []),
        '-c',
        'copy',
        // Apple players only open H.265 under this name
        ...(hevc ? ['-tag:v', 'hvc1'] : []),
        '-movflags',
        '+faststart',
        '-f',
        'mp4',
        target,
    ];
}

/** Write the recording to `file`; an older one stays until the new one is complete. */
export async function writeRecording(
    data: RecordingData,
    o: { ffmpeg: string; file: string; signal?: AbortSignal },
): Promise<void> {
    if (!data.video.length) {
        throw new Error('the recording holds no video');
    }
    const [video, audio, part] = ['video', 'audio', 'part'].map(x => `${o.file}.${x}`);
    try {
        await writeFile(video, data.video);
        if (data.audio?.length) {
            await writeFile(audio, data.audio);
        }
        await new Promise<void>((resolve, reject) => {
            execFile(
                o.ffmpeg,
                recordingArgs(data, video, data.audio?.length ? audio : undefined, part),
                { timeout: 60_000, killSignal: 'SIGKILL', signal: o.signal },
                (error, _stdout, stderr) =>
                    error ? reject(new Error(`ffmpeg: ${stderr.trim().slice(-300) || error.message}`)) : resolve(),
            );
        });
        await rename(part, o.file);
    } finally {
        await Promise.all([video, audio, part].map(f => rm(f, { force: true })));
    }
}
