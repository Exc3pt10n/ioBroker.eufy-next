/**
 * What go2rtc asks the adapter for while it runs: livestreams that start when a player opens their fixed address, and the
 * microphone of a browser for a camera's speaker.
 *
 *   player ──opens <camera>_live──▶ go2rtc ──runs its "echo" source──▶ on-demand-source ──asks──▶ this server
 *
 * The answer is the address of the camera's own stream inside go2rtc, given once that stream is playable. go2rtc's HTTP
 * and RTSP sources give up after 5 s, which is too short for a battery camera; its "echo" source has no such limit.
 *
 *   browser ──microphone (WebRTC)──▶ go2rtc stream <camera>_talk ──"exec" source──▶ talk-source ──POST──▶ this server
 *
 * The microphone has a stream of its own, so it does not count as a viewer or a producer of the camera's stream.
 */
import { randomBytes } from 'node:crypto';
import { type IncomingMessage, type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { MICROPHONE_RATE } from './talk';

/** Name of the stream with the fixed address that belongs to a camera's stream. */
export function fixedStream(stream: string): string {
    return `${stream}_live`;
}

/** Name of the stream that takes the microphone for a camera's speaker. */
export function talkStream(stream: string): string {
    return `${stream}_talk`;
}

/** The program go2rtc runs: prints what the URL in its first argument answers. */
const SOURCE_SCRIPT = path.join(__dirname, 'on-demand-source.js');
/** The program go2rtc runs for a microphone: sends its input to the URL in its first argument. */
const TALK_SCRIPT = path.join(__dirname, 'talk-source.js');

/** Answers go2rtc on loopback only, and only for the secret address in its configuration. */
export class OnDemandServer {
    private server?: Server;
    private readonly token = randomBytes(16).toString('hex');

    /**
     * @param open starts the camera's stream if needed; resolves with its address once it is playable
     * @param talk plays a microphone on the camera's speaker; resolves when the conversation is over
     */
    public constructor(
        private readonly open: (stream: string) => Promise<string>,
        private readonly talk: (stream: string, microphone: IncomingMessage) => Promise<void>,
    ) {}

    public async listen(): Promise<void> {
        const server = createServer((req, res) => {
            const [, token, stream] = (req.url ?? '').split('/');
            if (token !== this.token || !stream) {
                res.writeHead(404).end();
                return;
            }
            const name = decodeURIComponent(stream);
            const answer = req.method === 'POST' ? this.talk(name, req).then(() => '') : this.open(name);
            answer.then(
                url => res.end(url),
                e => res.writeHead(503).end(e instanceof Error ? e.message : String(e)),
            );
        });
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
        });
        this.server = server;
    }

    /** go2rtc's source for the fixed stream of `stream`. */
    public source(stream: string): string {
        return `echo:"${process.execPath}" "${SOURCE_SCRIPT}" ${this.url(stream)}`;
    }

    /**
     * go2rtc's sources for the talk stream of `stream`. One source takes one microphone, and go2rtc notices some seconds
     * late that a page was closed: a page opened again meanwhile gets the next source.
     */
    public talkSources(stream: string): string[] {
        const format = `#backchannel=1#audio=s16le/${MICROPHONE_RATE}#format=pcm`;
        return [1, 2, 3].map(n => `exec:"${process.execPath}" "${TALK_SCRIPT}" ${this.url(stream)}/${n}${format}`);
    }

    private url(stream: string): string {
        const { port } = this.server!.address() as AddressInfo;
        return `http://127.0.0.1:${port}/${this.token}/${encodeURIComponent(stream)}`;
    }

    public close(): void {
        this.server?.close();
        this.server?.closeAllConnections();
        this.server = undefined;
    }
}
