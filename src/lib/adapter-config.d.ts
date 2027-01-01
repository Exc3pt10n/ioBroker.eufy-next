// Augments the ioBroker adapter config with this adapter's native settings (see admin/jsonConfig.json).
declare global {
    namespace ioBroker {
        interface AdapterConfig {
            email: string;
            password: string;
            countryCode: string;
            openudid: string;
            pollIntervalMin: number;
            eventResetSec: number;
            saveSnapshots: boolean;
            ffmpegPath: string;
            /** own go2rtc binary; empty = the one the adapter downloads */
            go2rtcPath: string;
            excludeDevices: string;
            sdkDebug: boolean;
            liveEnabled: boolean;
            liveHostname: string;
            /** go2rtc player / API port */
            port: number;
            /** local address go2rtc listens on; 0.0.0.0 = all interfaces */
            bind: string;
            liveRtspPort: number;
            liveWebrtcPort: number;
            liveMaxDurationSec: number;
            liveIdleSec: number;
            clipDurationSec: number;
            /** livestreams have a fixed address that starts them; go2rtc then runs all the time */
            liveOnDemand: boolean;
            /** a page per camera sends the browser's microphone to its speaker; go2rtc then runs all the time */
            liveTalk: boolean;
            /** how long a livestream started for an event waits for its first viewer */
            livePrewarmSec: number;
            /** length of info.recentEvents; 0 = off */
            eventHistoryCount: number;
            liveRtspUsername: string;
            liveRtspPassword: string;
            liveSnapshot: boolean;
            liveAudio: boolean;
            secure: boolean;
            certPublic: string;
            certPrivate: string;
            verifyMethod: 'email' | 'sms';
            snapshotDataUrl: boolean;
        }
    }
}

export {};
