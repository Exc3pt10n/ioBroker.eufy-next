/**
 * Where the picture of an event comes from when the SDK's own download does not deliver it: the cloud's file decrypted
 * here, or the copy a HomeBase keeps.
 */
import { type TimerApi, nodeTimers } from './livestream';

/** The parts of the SDK that open the "eufysecurity" wrapper (v1: only the first 256 bytes are encrypted). */
export interface ImageDecoder {
    isV1Image: (data: Buffer) => boolean;
    decodeImageV1: (data: Buffer, p2pDid: string) => Buffer | null;
    getIdSuffix: (p2pDid: string) => number;
}

/** The highest value the SDK's `getIdSuffix` computes from a P2P id. */
const MAX_ID_SUFFIX = 36;

/** A P2P id whose `getIdSuffix` is `suffix`: nothing else of the id enters the key. */
export function didWithSuffix(suffix: number): string {
    // the suffix is a + b + c + d, with c counted twice below 5; c is therefore 0 or 9 here
    const c = suffix > 27 ? 9 : 0;
    let rest = suffix - c;
    const [a, b, d] = [0, 0, 0].map(() => {
        const digit = Math.min(rest, 9);
        rest -= digit;
        return digit;
    });
    return `X-${a}${b}0${c}0${d}-X`;
}

function startsLikeJpeg(data: Buffer | null): data is Buffer {
    return !!data && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
}

/**
 * Decrypt a thumbnail as the cloud or a station sent it; data in another format is returned as it is. When the P2P id
 * does not fit (T8172 without a HomeBase), the few other keys there can be are tried.
 *
 * @param data the file
 * @param p2pDid the P2P id the picture should belong to
 * @param sdk the SDK's decoder
 * @param debug receives how the picture was wrapped; no serial number, no key
 */
export function decodeThumbnail(
    data: Buffer,
    p2pDid: string | undefined,
    sdk: ImageDecoder,
    debug: (msg: string) => void,
): Buffer {
    if (!sdk.isV1Image(data)) {
        return data;
    }
    const own = p2pDid ? sdk.decodeImageV1(data, p2pDid) : null;
    if (startsLikeJpeg(own)) {
        return own;
    }
    // "eufysecurity" + separator + serial number (16) + separator + code (10) + separator
    const about =
        `encrypted event thumbnail (v1) of a ${data.subarray(13, 18).toString('latin1').replace(/\W/g, '?')}, ` +
        `code ${/^\d{10}$/.test(data.subarray(30, 40).toString('latin1')) ? 'valid' : 'unusual'}, ` +
        `id number ${p2pDid ? sdk.getIdSuffix(p2pDid) : 'unknown'}`;
    for (let suffix = 0; suffix <= MAX_ID_SUFFIX; suffix++) {
        const image = sdk.decodeImageV1(data, didWithSuffix(suffix));
        if (startsLikeJpeg(image)) {
            debug(`${about}: readable with id number ${suffix}`);
            return image;
        }
    }
    debug(`${about}: no id number from 0 to ${MAX_ID_SUFFIX} fits`);
    return own ?? data;
}

/** The on-station paths an event names for its picture, best first. */
export function stationImagePaths(event: Record<string, unknown>): string[] {
    const paths = [event.pic_filepath, event.cover_path, event.file_path].filter(
        (p): p is string => typeof p === 'string' && p !== '',
    );
    // file_path is the recording on most stations; a HomeBase 3 keeps a picture next to it ("snapshort" is its spelling)
    const beside = paths.flatMap(p => (/\.zxvideo$/i.test(p) ? [p.replace(/[^/]*$/, 'snapshort.jpg')] : []));
    return [...new Set([...paths, ...beside])].filter(p => !/\.(zxvideo|dat|mp4)$/i.test(p));
}

interface StationImage {
    file: string;
    data: Buffer;
}

/** Structural subset of the SDK's `P2PSession`. */
export interface ImageSession {
    requestImage: (file: string, opts?: { accountId?: string; channel?: number }) => void;
    on: (event: 'image', listener: (image: StationImage) => void) => unknown;
    off: (event: 'image', listener: (image: StationImage) => void) => unknown;
}

/** Ask a station for a picture it stores; rejects when it does not answer in time. */
export async function requestStationImage(
    session: ImageSession,
    file: string,
    accountId: string | undefined,
    timers: TimerApi = nodeTimers,
    timeoutMs = 10_000,
): Promise<Buffer> {
    let answered: (data: Buffer | undefined) => void;
    const answer = new Promise<Buffer | undefined>(resolve => (answered = resolve));
    const onImage = (image: StationImage): void => {
        // some answers do not repeat the path
        if (!image.file || image.file === file) {
            answered(image.data);
        }
    };
    const timer = timers.set(() => answered(undefined), timeoutMs);
    session.on('image', onImage);
    try {
        session.requestImage(file, { accountId });
        const data = await answer;
        if (!data?.length) {
            throw new Error(data ? 'the HomeBase sent no data' : 'the HomeBase did not answer');
        }
        return data;
    } finally {
        timers.clear(timer);
        session.off('image', onImage);
    }
}
