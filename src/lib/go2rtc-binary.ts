/**
 * The go2rtc program: one fixed release (go2rtc-release.ts), downloaded from go2rtc's GitHub releases on first use,
 * checked against the checksum shipped with the adapter and kept in the instance data directory.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { gunzipSync, inflateRawSync } from 'node:zlib';
import { GO2RTC_FILES, GO2RTC_VERSION } from './go2rtc-release';

const DOWNLOAD_TIMEOUT_MS = 120_000;

export interface Go2rtcBinaryOptions {
    /** Directory the program is kept in; nothing else may be stored there. */
    dir: string;
    log: { info: (msg: string) => void; warn: (msg: string) => void };
    /** For tests. */
    platform?: string;
    version?: string;
    files?: typeof GO2RTC_FILES;
    download?: (url: string) => Promise<Buffer>;
}

/** `<process.platform>-<architecture>` of this host, as in {@link GO2RTC_FILES}. */
export function hostPlatform(): string {
    const variables = process.config.variables as { arm_version?: string | number };
    const armv6 = process.arch === 'arm' && String(variables.arm_version) === '6';
    return `${process.platform}-${armv6 ? 'armv6' : process.arch}`;
}

/** Whether go2rtc publishes a program for this host. */
export function hasGo2rtcFor(platform = hostPlatform()): boolean {
    return !!GO2RTC_FILES[platform];
}

/** The first file in a tar archive whose name begins with `go2rtc`. */
function fromTar(tar: Buffer): Buffer | undefined {
    const text = (at: number, length: number): string =>
        tar
            .subarray(at, at + length)
            .toString('latin1')
            .replace(/\0.*$/s, '');
    for (let at = 0; at + 512 <= tar.length && tar[at] !== 0;) {
        const size = parseInt(text(at + 124, 12).trim(), 8) || 0;
        const isFile = tar[at + 156] === 0x30 || tar[at + 156] === 0;
        if (isFile && path.posix.basename(text(at, 100)).startsWith('go2rtc')) {
            return tar.subarray(at + 512, at + 512 + size);
        }
        at += 512 + Math.ceil(size / 512) * 512;
    }
    return undefined;
}

/** The first file in a zip archive whose name begins with `go2rtc`. */
function fromZip(zip: Buffer): Buffer | undefined {
    const end = zip.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
    if (end < 0) {
        return undefined;
    }
    let at = zip.readUInt32LE(end + 16);
    for (let n = zip.readUInt16LE(end + 10); n > 0; n--) {
        const method = zip.readUInt16LE(at + 10);
        const packed = zip.readUInt32LE(at + 20);
        const nameLength = zip.readUInt16LE(at + 28);
        const name = zip.subarray(at + 46, at + 46 + nameLength).toString();
        if (path.posix.basename(name).startsWith('go2rtc')) {
            const local = zip.readUInt32LE(at + 42);
            const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
            const data = zip.subarray(start, start + packed);
            return method === 0 ? data : inflateRawSync(data);
        }
        at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    }
    return undefined;
}

/** The go2rtc program inside a release archive. */
export function extractGo2rtc(file: string, archive: Buffer): Buffer {
    const program = file.endsWith('.zip') ? fromZip(archive) : fromTar(gunzipSync(archive));
    if (!program?.length) {
        throw new Error(`${file} contains no go2rtc program`);
    }
    return program;
}

async function fetchFile(url: string): Promise<Buffer> {
    const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
    }
    return Buffer.from(await res.arrayBuffer());
}

/** Provides the path of the go2rtc program and downloads it when it is missing. */
export class Go2rtcBinary {
    private pending?: Promise<string>;

    public constructor(private readonly o: Go2rtcBinaryOptions) {}

    /** Path of the program. Calls while a download runs share it; after a failure the next call tries again. */
    public get(): Promise<string> {
        this.pending ??= this.provide().finally(() => (this.pending = undefined));
        return this.pending;
    }

    private async provide(): Promise<string> {
        const version = this.o.version ?? GO2RTC_VERSION;
        const platform = this.o.platform ?? hostPlatform();
        const suffix = platform.startsWith('win32') ? '.exe' : '';
        const target = path.join(this.o.dir, `go2rtc-${version}${suffix}`);
        if (existsSync(target)) {
            return target;
        }
        try {
            await this.install(target, version, platform);
        } catch (e) {
            const why = e instanceof Error ? e.message : String(e);
            const older = this.stored().find(f => /^go2rtc-\d+\.\d+\.\d+(\.exe)?$/.test(f));
            if (!older) {
                throw new Error(`go2rtc ${version} could not be downloaded from GitHub: ${why}`);
            }
            this.o.log.warn(`go2rtc ${version} could not be downloaded from GitHub (${why}) — using ${older}`);
            return path.join(this.o.dir, older);
        }
        for (const f of this.stored().filter(f => f !== path.basename(target))) {
            try {
                rmSync(path.join(this.o.dir, f), { force: true });
            } catch {
                // still in use — removed with the next release
            }
        }
        return target;
    }

    private stored(): string[] {
        return existsSync(this.o.dir) ? readdirSync(this.o.dir).filter(f => f.startsWith('go2rtc-')) : [];
    }

    private async install(target: string, version: string, platform: string): Promise<void> {
        const asset = (this.o.files ?? GO2RTC_FILES)[platform];
        if (!asset) {
            throw new Error(`there is no go2rtc for ${platform}`);
        }
        this.o.log.info(`Downloading go2rtc ${version} (${asset.file}) from GitHub`);
        const url = `https://github.com/AlexxIT/go2rtc/releases/download/v${version}/${asset.file}`;
        const archive = await (this.o.download ?? fetchFile)(url);
        if (createHash('sha256').update(archive).digest('hex') !== asset.sha256) {
            throw new Error(`the checksum of ${asset.file} is wrong`);
        }
        const program = extractGo2rtc(asset.file, archive);
        mkdirSync(this.o.dir, { recursive: true });
        // complete or not there at all: a program cut short must never be started
        const partial = `${target}.partial`;
        writeFileSync(partial, program, { mode: 0o755 });
        renameSync(partial, target);
    }
}
