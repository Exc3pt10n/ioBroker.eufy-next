![Logo](admin/eufy-next.svg)

# ioBroker.eufy-next

ioBroker adapter for **Anker eufy** devices — cameras, doorbells, HomeBases, locks, entry/leak/smoke sensors,
keypads, robot vacuums, mowers and smart lights — built on the new
[`@mega-yfue/eufy-sdk`](https://github.com/mega-yfue/eufy-sdk), which speaks the current eufy **v6 cloud**
with realtime events over push, MQTT and P2P.

Manufacturer: [eufy (Anker Innovations)](https://www.eufy.com/). German description: [doc/de/README.md](doc/de/README.md).

> Independent and unofficial. Not affiliated with, endorsed by, or sponsored by Anker Innovations or eufy.

> **Note:** For eufy devices that connect via P2P, for example through a HomeBase, there is also the adapter
> [eusec](https://github.com/iobroker-community-adapters/ioBroker.eusec). Both adapters can be installed in parallel.
> Cameras that use WebRTC without a HomeBase, such as the eufyCam S4 (T8172), need eufy-next for the livestream.

## Availability

The adapter is part of the ioBroker *Beta (latest)* repository and is published on npm as `iobroker.eufy-next`.

## Installation

Install from npm only: `iobroker url iobroker.eufy-next`, or Admin → custom URL → tab **npm** with
`iobroker.eufy-next`. Do **not** install from GitHub (custom URL → tab **GitHub**, or a `tarball/main` URL): the
compiled `build/` directory is not in the repository, so the start file `build/main.js` is missing and the instance
fails with "start file not found". If you installed that way, uninstall and install again from npm; settings and
objects are kept.

## How it works

The adapter contains **no per-model code**. For every device it asks the SDK what that device exposes
(`dev.describe()`) and generates the object tree from that manifest:

| Manifest                                   | ioBroker                                                           |
| ------------------------------------------ | ------------------------------------------------------------------ |
| capability (`battery`, `camera`, `light`…) | channel `eufy-next.0.<SN>.<capability>`                            |
| read (`level`, `brightness`, `mode`…)      | state with type/role/unit/`states` derived from the value's `kind` |
| writable read / stateful action            | the same state becomes writable (`ack=false` → command)            |
| momentary action without arguments         | `button` state                                                     |
| action with one argument                   | control state (keeps the last value sent)                          |
| action with several arguments              | `json` command state (array or object by argument name)            |
| event (`motion`, `doorbellPress`…)         | `events.<name>.triggered` / `.lastTriggered` / `.payload`          |

So a device only gets the controls it really supports, and devices or capabilities added to the SDK appear
automatically after an SDK update.

### Object tree

```
eufy-next.0
├── info.connection / loginStatus / loginMessage / captchaImage / pushConnected / mqttConnected / recentEvents
├── auth.verifyCode / captchaAnswer / relogin
└── <SERIAL>
    ├── info.name / model / modelName / available / unreachable / lastSeen / capabilities …
    ├── camera.enabled / nightVision / statusLed …
    ├── battery.level / charging …
    ├── link.lastSeen / rssi                                      (where the device reports them)
    ├── arming.mode
    ├── events.motion.triggered / lastTriggered / payload
    ├── events.personDetected.personName / personId              (cameras)
    ├── events.lastEvent
    ├── snapshot.url / dataUrl / updated / refreshStored / refreshLive / liveFallback   (cameras)
    ├── livestream.start / stop / url / rtsp / active / error / autoStart   (cameras)
    ├── livestream.fixedUrl / fixedRtsp                           (option Fixed livestream addresses)
    ├── clip.record / recording / updated / url / path / error    (cameras with a livestream)
    ├── recording.load / loading / updated / url / path / eventTime / error   (cameras on a HomeBase 2 or 3)
    ├── speaker.play / playing / error / talkUrl                  (cameras and doorbells with a speaker)
    ├── station.reboot / p2pConnected                             (HomeBase, standalone cameras)
    ├── ptz.zoom / presetGoto / presetSave / presetDelete / rotate360 / motionTracking   (pan & tilt cameras)
    └── doorbell.quickResponse / quickResponses                   (doorbells)
```

Values are updated live by the SDK's `propertyChanged` announcements. Writes are acknowledged when the
device reports the new value back.

### Events

Motion, person and doorbell events reach the adapter as eufy's push notifications, the same way as the app. **Leave the
notifications of the cameras switched on in the eufy app**, in the camera's settings and in the security mode that is
active: what eufy does not send, the adapter cannot see. To keep a phone quiet, switch the notifications off in the phone's
own system settings instead.

### Snapshots

For cameras the latest event thumbnail (motion, person, doorbell …) is stored in the ioBroker file system as
`eufy-next.0/<SERIAL>/snapshot.jpg`; `snapshot.url` holds the path (`/files/eufy-next.0/<SERIAL>/snapshot.jpg`).
For this, choose a notification style *with thumbnail* in the eufy app, not "text only". A picture eufy publishes late is
fetched up to a minute after the event.
`snapshot.refreshLive` captures a fresh frame — this needs `ffmpeg` and wakes battery cameras, so use it sparingly.

When a HomeBase 3 recognised a face, `events.personDetected.personName` holds the name given in the eufy app and `personId`
its number. They are written before `triggered` and `lastTriggered`, and are empty and 0 when nobody was recognised.

With `snapshot.liveFallback` = `true` (per camera, off by default) the adapter takes such a still on its own when the
thumbnail of an event is missing or unreadable. If the thumbnail arrives later after all, it replaces the still.

`info.recentEvents` holds the last camera events (motion, person, doorbell …) of all cameras as JSON, newest first, e.g. for
a gallery. `image` is empty until the picture has arrived. Option *List of recent camera events*: default 20, 0 = off.

```json
[{ "time": 1798801200000, "device": "T8210N...", "name": "Front door", "event": "doorbellPress",
   "image": "/files/eufy-next.0/T8210N.../events/1798801200000-doorbellPress.jpg" }]
```

### Livestream

Cameras that can stream get a `livestream` channel:

| State               | Role           | Meaning                                                          |
| ------------------- | -------------- | ---------------------------------------------------------------- |
| `livestream.start`  | `button.start` | Start streaming                                                  |
| `livestream.stop`   | `button.stop`  | Stop streaming                                                   |
| `livestream.url`    | `url`          | Player page `http://<host>:1984/stream.html?src=<SERIAL>` — only while streaming, otherwise empty |
| `livestream.rtsp`   | `url`          | `rtsp://<host>:8554/<SERIAL>` — only while streaming             |
| `livestream.active` | `indicator`    | Stream is playable: `true` only once the player server has the camera's data |
| `livestream.error`  | `text`         | Why the last start failed (e.g. no video from the camera); empty after a good start |
| `livestream.autoStart` | `switch`    | Start when the doorbell rings or a person is detected; off by default |
| `livestream.fixedUrl` | `url`        | Player page that starts the camera when opened (only with the option *Fixed livestream addresses*) |
| `livestream.fixedRtsp` | `url`       | The same for RTSP players                                        |

The adapter uses [go2rtc](https://github.com/AlexxIT/go2rtc) as player server and pushes the camera's video
(copied, never re-encoded) and sound (as AAC) into it with ffmpeg. go2rtc starts with the first stream and
stops one minute after the last one. The player page plays via MSE/HLS (with sound) or WebRTC.

- **Maximum duration** (default 120 s, tab *Livestream*): the stream ends on its own. Battery cameras drain while
  streaming, so keep it short; after that there is no automatic restart.
- **End when nobody is watching** (default 20 s, 0 = never): the stream ends this long after the last player was closed.
  Several views share one stream, so closing one of them does not stop the others. A stream that no player has opened yet
  runs until its maximum duration, which also stays the limit while somebody is watching.
- **Start on events**: with `livestream.autoStart` the picture is already there when somebody opens the view. The stream ends
  when no player has opened it within 60 s (option *Wait for a viewer after an event*).
- **Fixed livestream addresses** (off by default): a video element with `livestream.fixedUrl` is enough, no start button or
  script. The stream starts with the first player and ends after the last one. When it ends for another reason (maximum
  duration, `livestream.stop`), a player that stays open does not start it again: close it and open it again. go2rtc then
  runs all the time. **Every player that opens the address wakes the camera**, so do not use it in a view that is always
  visible or in a recorder when the camera runs on battery.
- A start the camera does not answer is tried again before `livestream.error` is set: once, or twice when the camera
  refused it at once.
- When the camera stops sending pictures, `livestream.active` turns `false` and the adapter opens the stream again.
- **Hostname**: the address put into the URLs. Empty = the host's first network address; set it if the player is
  opened from another device and that address is wrong.
- **Ports**: player/API 1984, RTSP 8554, WebRTC 8555 (TCP/UDP). The player port has **no login** — keep it in
  your home network and never forward it to the internet. RTSP can be protected with user/password.
  *Listen on address* restricts go2rtc to one address of the host (default `0.0.0.0` = all interfaces).
- While a stream runs, a still is stored as `snapshot.url` (option *Save a still from the running stream*).
- Sound: battery cameras send their sound in bursts. Browser players only play while picture and sound both have
  data, so the adapter fills the pauses with silence. Turn off *Livestream with sound* for video only.
- ffmpeg: the configured path, else the bundled `ffmpeg-static`.
- go2rtc: the configured path, else the release that belongs to the adapter version. The adapter downloads it once from
  go2rtc's GitHub releases, checks its checksum and keeps it in the instance data directory. Without access to GitHub,
  set the path of your own go2rtc in the options.

### Clips

Cameras with a livestream also get a `clip` channel. `clip.record` saves the next seconds (option *Length of a clip*,
default 10 s) as an MP4 file with sound, without re-encoding. A livestream that runs already is used and goes on;
otherwise one is started for the clip and ends with it. The clip begins when the stream is playable, so a few seconds
after the button. Each new clip replaces the last one of the camera.

| State            | Role         | Meaning                                                                     |
| ---------------- | ------------ | --------------------------------------------------------------------------- |
| `clip.record`    | `button`     | Record a clip                                                               |
| `clip.recording` | `indicator`  | A clip is being recorded                                                    |
| `clip.updated`   | `value.time` | Set last, when the new clip is ready: use it as trigger in scripts          |
| `clip.url`       | `url`        | `/files/eufy-next.0/<SERIAL>/clip.mp4` in the ioBroker file system          |
| `clip.path`      | `text`       | The file on the ioBroker host, for adapters that send files (e.g. messengers) |
| `clip.error`     | `text`       | Why the last clip failed; empty when fine                                   |

### Recordings of the camera

`recording.load` loads the recording the camera made of the last event by itself, as MP4 with sound. Unlike a clip it also
shows what led to the event. The channel exists for cameras on a HomeBase 2 or 3 (and the wall light cam T84A1), the stations
the SDK can read recordings from. Press it once the event is over; the recording is only complete then. `recording.updated`
is set last; `recording.url` / `path` name the file, `recording.eventTime` is the time of the event, `recording.error` says why
it failed. Only events since the adapter started can be loaded, and only when the HomeBase recorded them: it does not record
every ring.

### Announcements

Cameras and doorbells with a speaker get `speaker.play`: write the full path of a sound file on the ioBroker host or an
http(s) address, and the adapter plays it (at most 60 s). Any format ffmpeg reads works. For spoken text, let a text-to-speech
adapter create the file. `speaker.playing` is `true` meanwhile, `speaker.error` says why it failed. This wakes battery cameras.

### Talking from the browser

With the option *Talk through the camera from the browser* (off by default, tab *Livestream*) cameras with a speaker get
`speaker.talkUrl`: a page that sends the microphone to the camera while it is open. It can be opened in a tab or a view's iframe.

- **Browsers only allow the microphone on HTTPS pages.** Turn on HTTPS for the player in the tab *Livestream* and choose a
  certificate the browser trusts. In an iframe the microphone must be allowed as well: `<iframe allow="microphone" …>`.
- The camera needs a moment to open its speaker; what is said before that is lost. `speaker.playing` is `true` once it starts.
- The conversation ends about 3 s after the page was closed, and at the latest after the maximum duration of the livestream.
  After that, close the page for a few seconds and open it again. To see and hear the camera, open its livestream as well.
- **The page has no login**, like the player: everybody in your network who can open it can talk through the camera. Each time it
  is opened it wakes the camera, so do not use it in a view that is always visible. go2rtc runs all the time with this option.

### Station, PTZ presets, quick responses

- `station.reboot` restarts a HomeBase or a camera that is its own station (offline for a minute or two).
  `station.p2pConnected` shows whether a P2P session is open — sessions open on demand and close when idle, so
  `false` is the normal resting state, not a fault.
- `ptz.zoom` sets the zoom factor (1 = normal, e.g. 2 or 4) on cameras that report a zoom lens. It keeps the last value
  sent; the camera does not report its current zoom.
- `ptz.presetGoto` / `presetSave` / `presetDelete` take a preset id; `ptz.presets` lists stored presets where the
  camera can be asked for them.
- `doorbell.quickResponse` plays a quick response by voice id; `doorbell.quickResponsesRefresh` fills
  `doorbell.quickResponses` with the available ones where the doorbell supports reading them.

### Scripts: `listActions` / `callAction`

Every action a device offers — including those the SDK does not describe generically (e.g. `ptz.rotate`,
`ptz.preset.list`, `smartLight.setEffect`) — can be called from scripts:

```js
sendTo("eufy-next.0", "listActions", { sn: "T8410P..." }, (r) => log(JSON.stringify(r.result)));
sendTo("eufy-next.0", "callAction",
    { sn: "T8410P...", capability: "ptz", action: "rotate", args: ["left"] },
    (r) => log(r.error ?? JSON.stringify(r.result)));
// nested sub-APIs use a dot: action "preset.goto", args [2]
```

Only actions the device's manifest lists are accepted. Return values come back in `result` (Buffers as base64).

### Livestream over HTTPS

Tab *Livestream* → *Serve the player over HTTPS* with a certificate from the ioBroker system settings. Needed when
the player is embedded in a visualisation served over HTTPS (browsers block HTTP content there). The adapter then
also uses the player port + 1 on 127.0.0.1 internally.

## Requirements

- **Node.js ≥ 24.5.0** (required by the eufy-sdk; older versions log a warning and encrypted camera video may fail)
- js-controller ≥ 6.0.11, admin ≥ 7.6.20
- For snapshots from a running camera and for the livestream the adapter needs `ffmpeg` (remuxes the camera's video
  and encodes its sound) and [go2rtc](https://github.com/AlexxIT/go2rtc) (player server). ffmpeg is installed as npm
  dependency (`ffmpeg-static`), go2rtc is downloaded from GitHub when the adapter first needs it.
  A different ffmpeg or go2rtc can be set in the options.

## Configuration

1. Enter e-mail, password and the **country code** of your eufy account (e.g. `DE`).
   Recommended: create a second eufy account, share your devices with it in the eufy app and use that one here.
2. Start the instance. On the first login eufy sends a **verification code** (e-mail/SMS).
   Open the instance settings → tab **Login (2FA / captcha)**, enter the code and press *Submit code*
   (alternatively write the code to `eufy-next.0.auth.verifyCode`).
   **Do not save the settings while a login is pending** — that restarts the instance and invalidates the code.
3. If a captcha is requested, it is shown on the same tab (and in `info.captchaImage`); enter the characters there
   or write them to `auth.captchaAnswer`.

The session is stored in the instance data directory, so later restarts log in without 2FA.

| Option                 | Description                                                                 |
| ---------------------- | --------------------------------------------------------------------------- |
| Send 2FA code via      | E-mail (default) or SMS                                                     |
| Cloud poll interval    | How often cloud-only values are polled (realtime values arrive immediately) |
| Reset event states     | `events.*.triggered` is reset to `false` after this many seconds            |
| Save camera thumbnail  | Store the latest event thumbnail as a file                                  |
| Snapshot as data URL   | Additionally put the snapshot into `snapshot.dataUrl` for vis image/HTML widgets |
| ffmpeg path            | Optional; default is the bundled ffmpeg                                     |
| go2rtc path            | Optional; default is the release the adapter downloads                      |
| Recent camera events   | Length of the list in `info.recentEvents` (default 20, 0 = off)              |
| Ignore devices         | Serial numbers to skip                                                      |
| Client identity        | Leave empty; a stable random identity is generated per instance             |
| Verbose SDK logging    | Show SDK info/warnings in the ioBroker log (debug level always contains them) |

The options of the tab *Livestream* are described under [Livestream](#livestream), [Clips](#clips) and
[Talking from the browser](#talking-from-the-browser).

Developer information: [DEVELOPMENT.md](DEVELOPMENT.md).

## Changelog

<!--
    Placeholder for the next version (at the beginning of the line):
    ### **WORK IN PROGRESS**
-->

### 0.18.0 (2027-01-01)

- (Exc3pt10n) Uses `@mega-yfue/eufy-sdk` 0.9
- (Exc3pt10n) **Breaking:** the alarm and voice prompt volume of a HomeBase can now be read, so their states have new names:
  `siren.setAlarmVolume` is now `siren.alarmVolume`, `audio.setPromptVolume` is now `audio.promptVolume`
- (Exc3pt10n) **Breaking:** an alarm of a lock (e.g. a mechanical fault) arrives as `events.lockAlarm` with its name in the
  payload, no longer as `events.lockState`
- (Exc3pt10n) **Breaking:** `battery.recordDuration`, `recordInterval` and `recordAutoStop` exist only on cameras whose product
  has these settings; `siren.volume` offers the levels of the product
- (Exc3pt10n) New, depending on the device: `motion.motionDetectionType` (humans only or all motions), `treat.toss` (dog
  camera), `nvrRecording.*` and the hours since the last maintenance of a vacuum's parts
- (Exc3pt10n) The SDK no longer reconnects to a sleeping battery camera or its station after the connection ended
- (Exc3pt10n) Several cameras on a WebRTC station can stream at the same time, each over a connection of its own

### 0.17.0 (2027-01-01)

- (Exc3pt10n) New option: talk through the camera from the browser. `speaker.talkUrl` is a page that sends the microphone to the
  camera; browsers need HTTPS for it (issue #35)
- (Exc3pt10n) New: `events.personDetected.personName` / `personId` name the person whose face the HomeBase 3 recognised
  (issue #36)

### 0.16.1 (2027-01-01)

- (Exc3pt10n) A thumbnail the cloud does not have is also looked for next to the event's recording on the HomeBase 3
  (ring of the T8210, issue #40)
- (Exc3pt10n) `recording.load` says so when the HomeBase did not record the last event, instead of loading an older
  recording (issue #32)
- (Exc3pt10n) A livestream opened again right after its end no longer stops after a few seconds (issue #43)
- (Exc3pt10n) README: the notifications in the eufy app must stay switched on for the adapter to receive events

### 0.16.0 (2027-01-01)

- (Exc3pt10n) New option: fixed livestream addresses (`livestream.fixedUrl` / `fixedRtsp`) that start the camera when a
  player opens them (issue #30)
- (Exc3pt10n) New: `livestream.autoStart` starts the livestream when the doorbell rings or a person is detected; it ends when
  nobody opens it within 60 s (adjustable, issue #31)
- (Exc3pt10n) New: `recording.load` loads the camera's own recording of the last event from a HomeBase 2 or 3 as MP4
  (issue #32)
- (Exc3pt10n) New: `info.recentEvents` lists the last 20 camera events (adjustable) with their pictures (issue #33)
- (Exc3pt10n) New: `snapshot.liveFallback` takes a still from the camera when an event's thumbnail is missing or unreadable
  (issue #34)
- (Exc3pt10n) New: `speaker.play` plays a sound file on the speaker of the camera or doorbell (issue #29)

### 0.15.0 (2027-01-01)

- (Exc3pt10n) Event thumbnails that arrived with an unreadable beginning (T8172 without a HomeBase) are decrypted: when the
  camera's own P2P id does not fit, the few other possible keys are tried (issue #39)
- (Exc3pt10n) An event thumbnail the cloud does not have (HTTP 404, e.g. doorbell T8210 on a HomeBase 3) is read from the
  HomeBase when the event names its path there (issue #40)
- (Exc3pt10n) The adapter fetches a thumbnail itself as soon as the SDK has given it up instead of after 15 s
- (Exc3pt10n) New: `ptz.zoom` sets the zoom factor of cameras that report a zoom lens, 1 = normal (issue #38)

### 0.14.0 (2026-12-31)

- (Exc3pt10n) New: `clip.record` saves some seconds of a camera as an MP4 file (default 10 s), for cameras with a livestream
- (Exc3pt10n) A livestream ends 20 s after the last player was closed (new option, 0 = never). A stream nobody has opened
  yet still runs until its maximum duration

### 0.13.2 (2026-12-31)

- (Exc3pt10n) A livestream whose camera stops sending pictures without closing the stream is noticed after 5 s and
  opened again about 9 s later (at most 3 times and within the maximum duration)
- (Exc3pt10n) A start the camera refuses at once is tried up to two more times instead of one
- (Exc3pt10n) Livestreams start a little faster: the adapter remembers the sound format of each camera, checks more often
  whether the stream is playable and waits less before the second attempt
- (Exc3pt10n) The debug log names the longest pause without a picture when a livestream ends
- (Exc3pt10n) The log names the HTTP status when an event thumbnail cannot be downloaded. The debug line about unreadable
  thumbnails lists the fields of the event (it always said "none")

### 0.13.1 (2026-12-31)

- (Exc3pt10n) Livestreams start up to about a second faster: ffmpeg starts as soon as the camera's sound arrives, or at once
  when sound is switched off
- (Exc3pt10n) The second attempt after a start without a picture opens a new camera stream instead of using the stuck
  one again. For this the first attempt now waits up to 25 s instead of 20 s
- (Exc3pt10n) The thumbnail of an event (e.g. the doorbell) is also fetched and saved when a livestream of the same
  camera has stored a still in the meantime
- (Exc3pt10n) A PTZ command is sent once more when the connection to the camera closed before it was answered
- (Exc3pt10n) Thumbnails in a format that cannot be read (T8172) are no longer downloaded again and again; the debug
  log shows more about them

### 0.13.0 (2026-12-30)

- (Exc3pt10n) go2rtc 1.11.0 instead of 1.9.4: the still from an H.265 livestream (e.g. eufyCam S4) works, and the player
  page is newer
- (Exc3pt10n) The adapter downloads go2rtc itself from its GitHub releases (once, with a fixed checksum) and keeps it in
  the instance data directory. The npm package `go2rtc-static`, which ends at 1.9.4, is no longer used. The host needs
  access to github.com for this; otherwise set *Path to go2rtc*

### 0.12.0 (2026-12-30)

- (Exc3pt10n) Livestream: a start the camera does not answer is tried once more; `livestream.error` is only set when
  the second attempt fails as well
- (Exc3pt10n) Event thumbnails that eufy publishes late are fetched up to a minute after the event (e.g. the doorbell
  T8210 answered with HTTP 404 at first), and the picture of an earlier event is no longer stored as the new one
- (Exc3pt10n) The hint about the notification style only appears when the event really named no thumbnail
- (Exc3pt10n) go2rtc stops one minute after the last livestream, because it was seen to keep using CPU (#21). The player
  page and RTSP are not reachable after that until the next start
- (Exc3pt10n) New setting *Path to go2rtc* for an own binary. The bundled go2rtc 1.9.4 cannot take a still from an
  H.265 stream, 1.11.0 can
- (Exc3pt10n) Security: dependency `node-forge` 1.7.0 (npm audit)

### 0.11.0 (2026-12-27)

- (Exc3pt10n) Uses `@mega-yfue/eufy-sdk` 0.8
- (Exc3pt10n) `ptz.presetGoto` moves the camera to a preset again: the SDK now sends the go-to command (6035), before it
  sent the frame that saves a preset (6032)
- (Exc3pt10n) New devices through the SDK, e.g. the locks T85F0, T85F1, T85D2 and T85P1
- (Exc3pt10n) The SDK's new commands for vacuums (stop, wash/dry mops, mapping) and mowers (pause, resume, dock) carry
  no description there, so the adapter creates no states for them; they can be called with `callAction`

### 0.10.0 (2026-12-24)

- (Exc3pt10n) Uses `@mega-yfue/eufy-sdk` 0.7. The settings of a device, their choices and the way they are written now
  follow the description eufy publishes for each product
- (Exc3pt10n) **Breaking:** some choices have new numbers, as the eufy app uses them for the product. For example
  `camera.nightVision` of an eufyCam S (T8142) is now 100 = off, 102 = infrared, 103 = spotlights (was 0, 1, 2), and
  `camera.notificationStyle` of an indoor camera (T8410) is 0, 1, 2 (was 1, 2, 3). The current choices are in
  `common.states` of each object — check scripts and visualisations that write them
- (Exc3pt10n) **Breaking:** settings the product's description does not list are gone, e.g. sound detection, privacy and
  anti-theft detection on the T8142. Obsolete objects are removed on start (objects with custom settings are kept, with
  a warning)
- (Exc3pt10n) If the eufy cloud returns no product description, existing objects are kept and the device is set up again
  later
- (Exc3pt10n) `info.modelName` shows the product code (e.g. `T8142`): the SDK no longer knows a product name
- (Exc3pt10n) Removed the setting *Value cache TTL*: the SDK no longer has this cache
- (Exc3pt10n) Security: dependency `axios` 1.23.0 (npm audit)

### 0.9.0 (2026-12-09)

- (Exc3pt10n) New state `info.unreachable` (role `indicator.maintenance.unreach`) next to `info.available`, as the
  ioBroker type detector expects
- (Exc3pt10n) Livestream: the ports of the player, RTSP and WebRTC (TCP and UDP) are declared in js-controller's
  used-resources registry (js-controller with that feature; older versions are unaffected)
- (Exc3pt10n) Signal strength states (`link.rssi`, `camera.wifiRssi`, …) use the role `value.rssi`
- (Exc3pt10n) The German documentation moved from `docs/de/` to `doc/de/` and is listed in `common.docs`

### 0.8.0 (2026-12-08)

- (Exc3pt10n) Livestream: new option *Listen on address* (`bind`) to restrict the player, RTSP and WebRTC to one
  address of the host
- (Exc3pt10n) The player's web server settings use the ioBroker standard names `port`, `secure`, `certPublic` and
  `certPrivate`; existing settings are carried over automatically on the first start
- (Exc3pt10n) A failed verification code or captcha answer is no longer written to the log
- (Exc3pt10n) Object ids from cloud names keep only letters, digits, `_` and `-`
- (Exc3pt10n) Roles: `info.model` / `info.modelName` use `info.model`, `station.p2pConnected` uses `indicator`

### 0.7.1 (2026-12-03)

- (Exc3pt10n) `snapshot.refreshLive` stores the live picture again: the SDK returns it together with its size, and the
  adapter discarded it silently. A snapshot call that returns no image is now logged as a warning

### 0.7.0 (2026-12-03)

- (Exc3pt10n) Uses `@mega-yfue/eufy-sdk` 0.6. The object tree follows the SDK's new device descriptions:
- (Exc3pt10n) New: `link.lastSeen` / `link.rssi` (check-in and signal), `ptz.motionTracking` and `ptz.rotate360` on pan &
  tilt cameras, `leak.lowTemperature` / `lowTemperatureThreshold` on water sensors
- (Exc3pt10n) Lights are switched with `light.spotlightEnabled`; `light.isOn` is read-only. A successful write now shows
  the new value right away instead of waiting for the device's report
- (Exc3pt10n) **Breaking:** objects move or disappear with the SDK: `lastSeen` / `rssi` of sensors and keypads move from
  `contact.*`, `leak.*`, `smoke.*`, `keypad.*` to `link.*`; locks keep `lock.battery` and no longer get `battery.level`;
  the `co` and `smartDrop` capabilities are gone. Obsolete objects are removed on start (objects with custom settings
  are kept, with a warning) — adjust scripts and visualisations that use them
- (Exc3pt10n) Security: dependencies `cross-spawn` 7.1.2 and `node-forge` 1.4.4 (npm audit)

### 0.6.0 (2026-11-27)

- (Exc3pt10n) Livestream: pauses in the camera's sound are filled with silence. Battery cameras send their sound in
  bursts, and browser players stopped the picture (black image) while the audio track had no data
- (Exc3pt10n) New option *Livestream with sound* (on by default); off streams video only
- (Exc3pt10n) The log names who started or stopped a livestream; `livestream.error` is only reset when it held an error

### 0.5.0 (2026-11-27)

- (Exc3pt10n) Livestream: `livestream.active` and `livestream.url` are only set once go2rtc really has the camera's
  stream; before, a player opened right away could show "streams: unknown error" on battery cameras with a low frame
  rate
- (Exc3pt10n) Livestream starts faster (shorter ffmpeg stream analysis)
- (Exc3pt10n) New state `livestream.error` with the reason of a failed start

Older changes: [CHANGELOG_OLD.md](CHANGELOG_OLD.md)

## License

MIT License, see [LICENSE](LICENSE).

Copyright (c) 2026-2027 Exc3pt10n <kontakt@jansesoft.de>

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

The underlying [eufy-sdk](https://github.com/mega-yfue/eufy-sdk) is licensed under Apache-2.0.
