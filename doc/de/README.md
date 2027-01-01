# ioBroker.eufy-next – Deutsche Beschreibung

Adapter für **Anker eufy**-Geräte (Kameras, Türklingeln, HomeBases, Schlösser, Sensoren, Keypads, Saugroboter,
Mähroboter, Lampen) auf Basis des [`@mega-yfue/eufy-sdk`](https://github.com/mega-yfue/eufy-sdk) und der aktuellen
eufy-v6-Cloud. Hersteller: [eufy (Anker Innovations)](https://www.eufy.com/). Die vollständige Beschreibung steht in
der englischen [README](../../README.md).

> Unabhängiges, inoffizielles Projekt – nicht mit Anker Innovations oder eufy verbunden.

> **Hinweis:** Für eufy-Geräte, die sich per P2P verbinden, zum Beispiel über eine HomeBase, gibt es auch den Adapter
> [eusec](https://github.com/iobroker-community-adapters/ioBroker.eusec). Beide Adapter können parallel installiert
> werden. Kameras, die ohne HomeBase WebRTC nutzen, etwa die eufyCam S4 (T8172), brauchen für den Livestream
> eufy-next.

## Verfügbarkeit

Der Adapter steht im ioBroker-Repository „Beta (latest)“ und wird über npm als `iobroker.eufy-next` verteilt.
Wer bisher aus GitHub installiert hat, installiert einmal neu aus npm; Einstellungen und Objekte bleiben erhalten.

## Voraussetzungen

- **Node.js ≥ 24.5.0**, js-controller ≥ 6.0.11, Admin ≥ 7.6.20
- Zugriff auf github.com, damit der Adapter go2rtc für den Livestream einmalig laden kann (sonst den Pfad zu einem eigenen
  go2rtc angeben). ffmpeg wird mit dem Adapter installiert.

## Einrichtung

1. E-Mail, Passwort und Ländercode (z. B. `DE`) des eufy-Kontos eintragen. Am besten ein zweites eufy-Konto anlegen,
   die Geräte in der eufy-App damit teilen und dieses Konto verwenden – dann meldet der Adapter das Handy nie ab.
2. Instanz starten. eufy schickt beim ersten Login einen **Bestätigungscode** (E-Mail oder SMS, einstellbar). Im Tab
   **Anmeldung (2FA / Captcha)** der Instanzeinstellungen eingeben und *Code senden* klicken (oder in
   `eufy-next.0.auth.verifyCode` schreiben). Während der Anmeldung die Einstellungen **nicht speichern**, sonst startet
   die Instanz neu und der Code verfällt.
3. Wird ein Captcha verlangt, erscheint es im selben Tab (und in `info.captchaImage`).

Die Sitzung wird im Datenverzeichnis der Instanz gespeichert; spätere Neustarts kommen ohne 2FA aus.

## Datenpunkte

Alle Geräte erscheinen unter `eufy-next.0.<Seriennummer>` mit genau den Datenpunkten, die das SDK für dieses Gerät
anbietet (z. B. `camera.nightVision`, `battery.level`, `arming.mode`, `light.brightness`):

- **Erreichbarkeit:** `info.available` (`true` = erreichbar) und umgekehrt `info.unreachable` (`true` = nicht
  erreichbar, Rolle `indicator.maintenance.unreach`).
- **Werte** werden live aktualisiert; schreibbare Werte lösen beim Setzen (ohne `ack`) einen Befehl aus.
- **Ereignisse** (Bewegung, Person, Klingel, Alarm …) unter `events.<name>.triggered`, `lastTriggered`, `payload`.
  Sie kommen wie bei der App als Push-Benachrichtigung von eufy. Die Benachrichtigungen der Kameras müssen deshalb in der
  eufy-App eingeschaltet bleiben, in den Einstellungen der Kamera und im aktiven Sicherheitsmodus. Soll das Handy still
  bleiben, die Benachrichtigungen in den Systemeinstellungen des Handys ausschalten.
- **Erkannte Person:** Hat eine HomeBase 3 ein Gesicht erkannt, steht der in der eufy-App vergebene Name in
  `events.personDetected.personName` und die Nummer in `personId`, sonst sind sie leer und 0.
- **Snapshots** von Kameras: `snapshot.url` (Datei), `snapshot.dataUrl` (für `<img src>`), aktualisiert bei Ereignissen
  mit Vorschaubild. Dafür in der eufy-App eine Benachrichtigungsart *mit Vorschaubild* wählen. Stellt eufy das Bild
  verspätet bereit, holt der Adapter es bis zu eine Minute nach dem Ereignis.
- **Ersatzbild:** Mit `snapshot.liveFallback` (je Kamera, standardmäßig aus) nimmt der Adapter ein Standbild der Kamera auf,
  wenn das Vorschaubild eines Ereignisses fehlt oder unlesbar ist. Das weckt Akku-Kameras.
- **Letzte Ereignisse:** `info.recentEvents` enthält die letzten 20 Kamera-Ereignisse (einstellbar, 0 = aus) als JSON mit Zeit,
  Kamera, Art und Bildadresse, das neueste zuerst.
- **Livestream:** `livestream.start` drücken. Sobald der Player Daten von der Kamera hat, wird `livestream.active` zu
  `true` und `livestream.url` enthält die Player-Seite (go2rtc, Port 1984), `livestream.rtsp` die RTSP-Adresse (Port 8554). Antwortet die Kamera nicht, versucht
  der Adapter den Start erneut (einmal, bei sofortiger Ablehnung zweimal); schlägt auch das fehl, steht der Grund in `livestream.error`. Sendet die Kamera
  während des Streams keine Bilder mehr, wird er neu geöffnet. go2rtc endet eine
  Minute nach dem letzten Stream. Der Adapter lädt go2rtc einmalig von GitHub (feste
  Version mit geprüfter Prüfsumme). Ohne Zugriff auf github.com lässt sich in den Einstellungen der Pfad zu einem
  eigenen go2rtc angeben. Akku-Kameras senden ihren Ton nur stoßweise; Pausen füllt der Adapter mit Stille,
  sonst bleibt das Bild im Browser schwarz. Mit der Option *Livestream mit Ton* aus gibt es nur Bild.
  Der Stream endet nach der Höchstdauer (Standard 120 s), weil Akku-Kameras beim Streamen leerlaufen. Den Player-Port
  nur im Heimnetz nutzen und nicht ins Internet weiterleiten. Mit *Auf Adresse lauschen* lässt sich go2rtc auf eine
  Adresse des Hosts beschränken (Standard `0.0.0.0` = alle Schnittstellen).
  20 Sekunden nach dem Schließen des letzten Players endet er von selbst (einstellbar, 0 = nie).
- **Livestream über HTTPS:** Ist die Visualisierung selbst über HTTPS erreichbar, im Tab *Livestream* die Option *Player per
  HTTPS ausliefern* einschalten und ein Zertifikat aus den ioBroker-Systemeinstellungen wählen. Browser blockieren
  HTTP-Inhalte dort.
- **Livestream bei Ereignissen:** Mit `livestream.autoStart` startet der Stream beim Klingeln oder bei einer erkannten Person. Öffnet
  ihn 60 Sekunden lang niemand (einstellbar), endet er.
- **Feste Livestream-Adressen** (Option, standardmäßig aus): `livestream.fixedUrl` und `livestream.fixedRtsp` starten die Kamera
  beim Öffnen. Endet der Stream durch die Höchstdauer oder `livestream.stop`, startet ein offener Player ihn nicht neu;
  dazu den Player schließen und erneut öffnen. go2rtc läuft dann dauerhaft. Jeder Player, der die Adresse öffnet, weckt die
  Kamera: bei Akku-Kameras nicht in dauerhaft sichtbaren Ansichten verwenden.
- **Aufnahme der Kamera:** `recording.load` lädt die Aufnahme des letzten Ereignisses von einer HomeBase 2 oder 3 als MP4. Am besten
  erst drücken, wenn das Ereignis vorbei ist. Datei und Zeit stehen in `recording.path`, `recording.url` und
  `recording.eventTime`. Die HomeBase zeichnet nicht jedes Klingeln auf; dann steht das in `recording.error`.
- **Durchsagen:** `speaker.play` spielt eine Tondatei (voller Pfad auf dem ioBroker-Host oder http-Adresse, höchstens 60 s) über
  den Lautsprecher der Kamera oder Klingel. Für Text die Datei mit einem Sprachausgabe-Adapter erzeugen.
  `speaker.playing` ist währenddessen `true`, ein Fehler steht in `speaker.error`. Das weckt Akku-Kameras.
- **Gegensprechen im Browser** (Option, standardmäßig aus): `speaker.talkUrl` ist eine Seite, die das Mikrofon an die Kamera
  überträgt, solange sie geöffnet ist. Browser erlauben das Mikrofon nur über HTTPS; dazu HTTPS für den Player einschalten und
  ein Zertifikat wählen, dem der Browser vertraut. Ein iframe braucht zusätzlich `allow="microphone"`. Das Gespräch endet
  etwa 3 Sekunden nach dem Schließen der Seite, spätestens nach der Höchstdauer des Livestreams. Die Seite hat keine Anmeldung:
  Jeder, der sie im Netz öffnen kann, kann über die Kamera sprechen. Jedes Öffnen weckt die Kamera.
- **Clips:** `clip.record` speichert die nächsten Sekunden einer Kamera (Standard 10 s) als MP4 mit Ton. Läuft kein
  Livestream, startet der Adapter einen und beendet ihn danach. `clip.updated` ändert sich, wenn der Clip fertig ist;
  `clip.path` ist die Datei auf dem ioBroker-Host, `clip.url` die Adresse im ioBroker-Dateisystem. Jeder neue Clip ersetzt
  den letzten.
- **Station:** `station.reboot` startet eine HomeBase oder eine Kamera ohne HomeBase neu; `station.p2pConnected` zeigt
  eine offene P2P-Sitzung (`false` ist der normale Ruhezustand).
- **Zoom** (`ptz.zoom`, 1 = normal) und **PTZ-Presets** (`ptz.presetGoto` …), 360°-Schwenk (`ptz.rotate360`) und Bewegungsverfolgung (`ptz.motionTracking`), **Schnellantworten** der Türklingel (`doorbell.quickResponse`) sowie
  `sendTo` mit `listActions` / `callAction` für Skripte.

## Weitere Einstellungen

Die Einstellungen des Tabs *Livestream* sind oben bei den Datenpunkten beschrieben. Im Tab *Optionen*:

| Einstellung | Bedeutung |
|---|---|
| Cloud-Abfrageintervall | Abstand, in dem Werte abgefragt werden, die nur in der Cloud stehen (Standard 10 Minuten) |
| Ereignis-Datenpunkte zurücksetzen | Nach dieser Zeit wird `events.*.triggered` wieder `false` (Standard 30 s, 0 = nie) |
| Kamera-Vorschaubild speichern | Speichert das Vorschaubild eines Ereignisses als Datei |
| Snapshot als Data-URL | Schreibt das Bild zusätzlich in `snapshot.dataUrl` |
| Liste der letzten Kamera-Ereignisse | Länge der Liste in `info.recentEvents` (Standard 20, 0 = aus) |
| Pfad zu ffmpeg / go2rtc | Nur nötig, wenn eigene Programme verwendet werden sollen |
| Geräte ignorieren | Seriennummern, die der Adapter auslässt |
| Client-Kennung | Leer lassen; der Adapter erzeugt selbst eine feste Kennung |
| Ausführliches SDK-Logging | Zeigt Meldungen des SDK im ioBroker-Log |
