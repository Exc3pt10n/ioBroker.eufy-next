/**
 * The thumbnail of a detection event. eufy publishes it some seconds after the push that announces it (a 404 until
 * then). The SDK fetches it on its own and tries again for about 6 s; after that it gives the address up, so the
 * adapter fetches the picture itself, at once and a few more times.
 */

/** When the SDK's stored thumbnail is looked at, in ms after the event. The SDK's own attempts end after about 6 s. */
const STORED_AT_MS = [3000, 7000, 10_000];
/** When the adapter fetches the thumbnail itself, in ms after the event; also as soon as the SDK has given it up. */
const DOWNLOAD_AT_MS = [15_000, 30_000, 60_000];
/** Bytes some thumbnails carry behind the end of the picture. */
const MAX_TRAILER_BYTES = 1024;

export interface EventImageOptions {
    /** Whether a stored picture belongs to an earlier event (the SDK keeps the last one until a new one arrives). */
    isOld: (image: Buffer) => boolean;
    /** The SDK's stored thumbnail now; rejects while there is none. */
    stored: () => Promise<unknown>;
    /** Fetch this event's thumbnail from the cloud or the station; absent when the event named neither. */
    download?: () => Promise<Buffer>;
    delay: (ms: number) => Promise<unknown>;
    /** True once the picture is no longer wanted (a newer one is stored, the adapter stops). */
    superseded: () => boolean;
    debug: (msg: string) => void;
    /** Called once, as soon as the picture could not be had; a later attempt may still succeed. */
    onMissing?: () => void;
}

/** The picture, or why there is none; neither when it was superseded. */
export interface EventImageResult {
    image?: Buffer;
    failure?: string;
}

/** The JPEG in `data` without bytes behind its end, or undefined when `data` is not a complete JPEG. */
export function completeJpeg(data: Buffer): Buffer | undefined {
    if (data.length < 5 || data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) {
        return undefined;
    }
    const end = data.lastIndexOf(Buffer.from([0xff, 0xd9]));
    if (end < 3 || data.length - end - 2 > MAX_TRAILER_BYTES) {
        return undefined;
    }
    return data.subarray(0, end + 2);
}

/** Whether the SDK's stored thumbnail will not come any more (`reason` of its StoredSnapshotUnavailableError). */
function gaveUp(e: unknown): boolean {
    const { reason } = (e ?? {}) as { reason?: unknown };
    return reason === 'invalid-image' || reason === 'download-failed' || reason === 'not-observed';
}

/** The SDK's download errors carry the HTTP status or the kind of failure next to a general message. */
export function downloadError(e: unknown): string {
    const { status, mediaFailure } = (e ?? {}) as { status?: unknown; mediaFailure?: unknown };
    const detail = typeof status === 'number' ? `HTTP ${status}` : mediaFailure;
    const message = e instanceof Error ? e.message : String(e);
    return typeof detail === 'string' ? `${message} (${detail})` : message;
}

/** Wait for the picture of one event. */
export async function waitForEventImage(o: EventImageOptions): Promise<EventImageResult> {
    let failure = 'no thumbnail arrived';
    let unreadable: Buffer | undefined;
    let elapsed = 0;
    const downloadAt = [...DOWNLOAD_AT_MS];
    let reported = false;
    const missing = (): void => {
        if (!reported) {
            reported = true;
            o.onMissing?.();
        }
    };
    const waitUntil = async (at: number): Promise<boolean> => {
        await o.delay(at - elapsed);
        elapsed = at;
        return !o.superseded();
    };
    for (const at of STORED_AT_MS) {
        if (!(await waitUntil(at))) {
            return {};
        }
        try {
            const image = await o.stored();
            if (Buffer.isBuffer(image) && image.length && !o.isOld(image)) {
                return { image };
            }
        } catch (e) {
            failure = e instanceof Error ? e.message : String(e);
            if (o.download && gaveUp(e)) {
                downloadAt.unshift(at);
                break;
            }
        }
    }
    for (const at of o.download ? downloadAt : []) {
        if (!(await waitUntil(at))) {
            return {};
        }
        try {
            const data = await o.download!();
            const image = completeJpeg(data);
            if (image) {
                return { image };
            }
            const hex = (part: Buffer): string => part.toString('hex');
            failure =
                `not a complete JPEG (${data.length} bytes, begins ${hex(data.subarray(0, 16))}, ` +
                `ends ${hex(data.subarray(-16))})`;
            if (unreadable?.equals(data)) {
                o.debug(`event thumbnail after ${at / 1000} s: the same unreadable data again, giving up`);
                break; // complete, but in a format nobody here can read: waiting does not change it
            }
            unreadable = data;
        } catch (e) {
            failure = downloadError(e);
        }
        o.debug(`event thumbnail after ${at / 1000} s: ${failure}`);
        missing();
    }
    missing();
    return { failure };
}
