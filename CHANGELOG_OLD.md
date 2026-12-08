# Older changes

### 0.4.1 (2026-11-26)

- (Exc3pt10n) Fixes for the ioBroker repository checker: no global timers or custom sleep, no use of
  `process.env`, no installation commands in the README, `.commitinfo` ignored
- (Exc3pt10n) ffmpeg: the configured path, else the bundled one (a system ffmpeg is no longer searched on `PATH`)

### 0.4.0 (2026-11-26)

- (Exc3pt10n) **Breaking:** the adapter is now distributed via npm. Installations from GitHub (`tarball/release`)
  no longer update — reinstall it from npm; settings and objects are kept
- (Exc3pt10n) Admin UI available in 11 languages
- (Exc3pt10n) State roles follow the ioBroker role list (no `level.mode`/`value.mode`; command states are readable)
- (Exc3pt10n) Objects with custom settings (history, InfluxDB, SQL …) are no longer deleted when a device stops
  providing them
- (Exc3pt10n) Configured intervals are validated in code; background errors are logged instead of being unhandled
- (Exc3pt10n) The go2rtc configuration (RTSP password, TLS key) is written to a protected file instead of the
  command line
- (Exc3pt10n) Doorbell press events use the role `sensor`

### 0.3.0 (2026-11-15)

- (Exc3pt10n) `station.reboot` and `station.p2pConnected` for HomeBases and standalone cameras
- (Exc3pt10n) PTZ presets: `ptz.presetGoto` / `presetSave` / `presetDelete` (+ `ptz.presets` where readable)
- (Exc3pt10n) Doorbell quick responses: `doorbell.quickResponse` (+ list where readable)
- (Exc3pt10n) `sendTo` commands `listActions` and `callAction` for every action a device offers
- (Exc3pt10n) 2FA code via e-mail or SMS (setting)
- (Exc3pt10n) Snapshot additionally as data URL (`snapshot.dataUrl`)
- (Exc3pt10n) Livestream player optionally over HTTPS with an ioBroker certificate
- (Exc3pt10n) Fix: rebuilding a device's objects after it gained capabilities no longer removes `info.stationSn`

### 0.2.0 (2026-11-15)

- (Exc3pt10n) Camera livestream: `livestream.start/stop/url/rtsp/active` with a bundled go2rtc player
  (MSE/HLS/WebRTC, RTSP), video copied, sound as AAC, configurable maximum duration (default 120 s)
- (Exc3pt10n) Still from the running stream as snapshot
- (Exc3pt10n) Bundled ffmpeg (ffmpeg-static) as fallback when no ffmpeg is on the host

### 0.1.0 (2026-11-15)

- (Exc3pt10n) Initial release based on `@mega-yfue/eufy-sdk` 0.5
- (Exc3pt10n) Manifest-driven object tree for all device families, live property updates, events, snapshots
- (Exc3pt10n) Login with 2FA and captcha from the admin UI
