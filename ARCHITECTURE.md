# Intermission for Plex: design

How the plugin works and why: what Plex reports, how playback becomes sensor states, and the measurements behind
the timing choices.

## Goals

- Turn Plex playback into HomeKit sensors that Apple Home automations can use: lights down when a movie plays, up
  gently when the credits start (never before), a little when paused.
- Event-driven. Plex pushes changes; the plugin reads from Plex around those events and never polls for them. The
  only timed read is a safety check of the session list every 2 minutes while something plays.
- Set up in a few taps: sign in with Plex, pick devices, choose a preset.
- Apple Home only. The plugin never controls lights; Home automations do.

Not goals: controlling lights directly; Homebridge 1.

Requires Homebridge 2, Node.js 22.10 or later (24, 26), and a Plex Media Server. Plex Pass on the server owner's account
adds webhooks and credits detection for new media, but is not required.

## What Plex reports

Measured with Plex Media Server 1.43 and Plex for Apple TV, using `tools/intermission-probe.mjs` (October 2026), then
checked against a real evening's diagnostics log.

| Source | Kind | Plex Pass | What it gives |
|---|---|---|---|
| Server notifications (`/:/websockets/notifications`) | Push, websocket | Not needed | State, position, item, player ID and session for every client report: every 10 s while playing, and at once on pause, resume, buffering, seek, skip and stop. No player name or user. |
| Webhooks | Push, HTTP POST | Needed | 12 event types with full metadata. Arrived 0.1 to 0.9 s before the session list showed the change. |
| Sessions (`/status/sessions`) | Pull | Not needed | Player, user, item and state of current playback |
| Markers (`/library/metadata/{id}?includeMarkers=1`) | Pull, once per item | Detection needs Plex Pass | Credits and intro markers, with a `final` flag on the last credits |

What shaped the design:

- **Seeks and skips send no webhook** but appear on the notification stream at once, as `buffering` at the new
  position followed by `playing`. The stream, not polling, keeps the credits timer accurate.
- **Which arrives first:** for pause, resume and stop the stream led the webhook by about 45 ms. For play the webhook
  wins; the stream's first report comes with the player's next 10-second report. Both are used, whichever is first.
- **Buffering** has no webhook; it counts as playing. **Stop** appears on the stream, so it works without webhooks.
- **Resume rewinds** a few seconds (a per-device setting the server can't read). The plugin uses the reported position.
- **Apple TV skips** report paused, then playing at the new position. Of about 50 skips, most gaps were under 0.4 s and
  the longest 1.23 s; deliberate pauses lasted 2.3 s or more. Hence the 1.5 s pause debounce.
- **Autoplay** (next episode, trailers, a cinema trailer into the movie) stops the item at or near its end and starts the
  next 0.6 to 7 s later. New playback after a stop partway through was always the user choosing something else. An
  iPhone seeking reported stopped then playing again 2 to 7 ms apart.
- **A new session can be missing from `/status/sessions`** for a moment after its first notification. The webhook for
  the same play arrived 3 to 76 ms later with the full session.
- **`media.scrobble`** arrived at 90.1% with Plex's default completion behaviour.
- Position extrapolation is accurate: 10.005 s of position per 10.002 s of wall time between Apple TV reports.

## Components

```
Plex server ──notifications──▶ NotificationStream ─┐
Plex (Plex Pass) ──webhooks──▶ WebhookServer ──────┼─▶ Controller (one per server) ─▶ PlaybackEngine (per player)
                                                   │          │                            │ events
                                                   │          ▼                            ▼
                                                   │   sensor states, button presses ◀─────┘
                                                   ▼
                                          SensorHub (one per sensor, shared by servers) ─▶ HomeKit accessory
```

| Module | Role |
|---|---|
| `src/engine/` | Per-player state machine; credits, intro, pause and stop timing |
| `src/plex/` | Server and plex.tv clients, notification websocket, webhook receiver, payload parsing, marker cache |
| `src/controller.ts` | One per server: feeds the engine, re-evaluates state sensors on every event, presses buttons |
| `src/players.ts` | Players seen playing, and following a chosen player that Plex gives a new ID |
| `src/sensors/` | Filters and conditions (`rules.ts`), HomeKit services (`sensor-accessory.ts`), combining servers (`sensor-hub.ts`) |
| `src/platform.ts` | Homebridge platform: accessories, start-up, daily Plex Pass check, shutdown |
| `src/setup-service.ts`, `src/report.ts` | What the settings page asks of Plex; the diagnostics file |
| `homebridge-ui/` | Settings page (`public/`) and its request handler (`server.js`) |

## Playback engine

One state machine per player: idle, playing, paused (buffering counts as playing), with credits and intro tracked
alongside. Events: `play`, `pause`, `resume`, `stop`, `seek`, `credits.start`, `credits.cancel`, `intro.start`,
`intro.end`. Every input is applied idempotently, so the same change from the stream and a webhook counts once.

### Credits

1. Each position report (notification, webhook `viewOffset`, or session read) is stored with its time. While playing,
   the current position is the last report plus the time since.
2. A timer is set for the next credits boundary and re-set on every report, so a seek moves it at once.
3. Credits come from the item's credits markers, cached per item; an item without markers is checked again after
   6 hours. A movie or episode without markers uses 95% of its runtime (adjustable, or off). Music, photos, Other
   Videos and Live TV never get credits.
4. **Latch:** once in the credits, a rewind of less than the re-arm distance (60 s) never leaves them, so the rewind on
   resume can't flick the lights.
5. **What counts as the credits** is one setting for every sensor: by default every credits marker starts credits, so a
   mid-credits scene between two markers counts as playing; or the first marker starts credits to the end; or only the
   final credits count. It is shared because sensors that follow the credits must agree: with a choice per sensor,
   "Playing, except the credits" and "In the credits" could both be off during a scene.

Intros come from intro markers, read in the same request. Skip Intro is a seek past the marker and ends the intro.

### Pauses

A pause counts after 1.5 s (adjustable in half-second steps). Shorter pauses, including skip bursts, change nothing.

### Stops

Only a stop at the end can be followed by autoplay, so the wait depends on where playback stopped:

- **Near the end** (from 15 s before the credits marker, or the last 60 s; without a marker, the final 10% of the
  runtime): the stop hold, 13 s by default, so the next episode never passes through Nothing Playing. Plex for Apple TV
  starts it 9.2 to 11.9 s after the last one stops. Movies and trailers have no such countdown and wait 4 s at most,
  which covers cinema trailers handing off to the movie. An unknown position or runtime counts as near the end, except
  for Live TV.
- **Anywhere else:** 0.25 s (or the stop hold, if shorter): long enough for players that stop and resume within
  milliseconds (an iPhone seeking: 2 to 7 ms), short enough that leaving a movie brings the lights up promptly. In
  two months of recorded use, 3 of 209 such stops were followed by the same item 0.35 to 0.92 s later (Plex restarting
  the stream); a longer wait would slow every other stop.

A pause reported just after the stop of the same item is usually late: reports can arrive out of order. The stop hold
runs on while Plex's session list is read, and only a session that is still listed is paused after all. A player that
is gone from the list without a stop has ended, with no hold.

### Session lookup

A notification has no player name or item details, so the first one for a new item reads `/status/sessions`. If the
session isn't listed yet, the read is retried twice, 1 s apart; a webhook for the same play usually arrives first and
supplies the session. Only then is a placeholder used (player ID, no title), and the next webhook for that item
replaces it and sends `play` again so sensors re-check their filters.

A player is forgotten when its playback ends, so players that come and go never pile up. A player already paused
when it first appears (Homebridge restarted mid-pause) counts as paused once the pause has lasted the debounce.

### Starting an item

Play counts the moment Plex reports it, before the markers are read. The exception is a start in the final 15% of
the runtime or past its end, which could be in the credits: that waits for the markers (at most 1.5 s, usually a few
milliseconds), so a resume in the credits goes straight to the credits instead of through playing. Plex for Apple TV
and Infuse report the previous item's position for the first moment of a new one, so a start that does land in the
credits waits 2.5 s more, or until a report moves it out of the credits.

**Trailers and extras** are in no library section. They count for a sensor whose libraries include a movie, TV or
Other Videos library (and for sensors on all libraries), not for one limited to music or photos. The *Trailers and
extras* setting (`extras: false`) turns them off for every sensor; Plex gives no reliable way to tell a trailer played
before a movie from one played while browsing, so it is one switch rather than two.

### When Plex goes quiet

- **An app that vanishes.** A force-quit, a crash or a power cut never reports a stop, and Plex sends none; the
  session just leaves `/status/sessions`. While anything plays, the list is read every 2 minutes, and a player
  missing from two reads in a row is counted as stopped.
- **A server that vanishes.** A server that loses power never closes its websocket, and this side only listens. A
  connection silent for 5 minutes is replaced by a new one without a log line (an idle server is that quiet), followed
  by a session read for anything missed.
- **A server that moves.** The saved address is checked at start; if the server is not there, plex.tv's server list
  gives its current addresses. The same happens while running once the stream has been down for 5 minutes. The log
  asks for *Refresh from Plex* in the settings page, which saves the new address.
- **A read that disagrees.** Every session read ends the players it no longer lists, including one whose session is
  still being looked up, so a stop missed while disconnected can't leave playback that never ends.

### Reads from Plex

| Moment | Reads |
|---|---|
| New item | One session read (skipped when a webhook supplied it), one marker read (cached) |
| Item with media conditions | One metadata read (cached) |
| Homebridge start, stream connect or reopen | One session read to restore state |
| While something plays | A session read every 2 minutes, to notice an app that vanished |
| Stream down while something plays | A session read every 5 minutes (Safety re-sync) until it reconnects |
| Daily | Plex Pass status and the library list |

## Sensors

Each sensor is one HomeKit accessory. State sensors are occupancy (recommended), motion or contact sensors; buttons are
stateless programmable switches.

| Condition | Optional exceptions | Used by |
|---|---|---|
| Playing | credits, intro | Simple (none); Simple + Credits and Every State (credits) |
| Paused | credits, intro | Every State (credits, so a pause during the credits stays in the credits) |
| Playing or paused | credits, intro | |
| In the credits | | Every State |
| In the intro | | |
| Nothing playing | | Every State |

Filters (devices or apps, people, libraries; libraries as `serverId/sectionId`, including Live TV) are OR within a
filter and AND across them; an empty filter allows everything.

**Devices.** Every app on a device reports the device's name as its player title, and since iOS 16 (apparently tvOS too) most apps get
the model name ("Apple TV", "iPhone") rather than the name the user gave it. A device (`config.devices`) is that
reported name: playback counts when the player reports it (case-insensitive) and is at home, meaning Plex marks it
local or its address is private. A remote player always reaches the server from a public address, so a same-named
device in someone else's house never matches; a private address marked remote happens when Plex runs in a Docker
bridge network without LAN Networks set. Sensors list device IDs (`filters.devices`) and apps left out
(`filters.exceptPlayers`); app IDs chosen one by one (`filters.players`) still work and are moved to devices by the
settings page. When two devices report one name, the player book notices (below) and setup offers **This one**, which
narrows the device to the apps last seen at the playing app's address (`apps`); new apps at that address join it.
Addresses are evidence, never labels or filters, so an address change breaks nothing: filters hold names and app IDs,
and the address is re-learned as soon as a known app plays. State sensors can also have **media conditions** on the library
item: picture shape (wide is 2.2:1 or wider), resolution, HDR (HDR includes Dolby Vision), content rating and Plex
labels (an episode also uses its show's). They are read from `/library/metadata`, not the session, so transcoding
can't change them, and unknown values fail. A letterboxed 2.39:1 film encoded as 16:9 reports 1.78; a Plex label is
the reliable choice for those.

**Player book.** Two-device detection: a name seen at one address, then another, then the first again belongs to two
devices; an address change moves a device once and never back. An address shared by players on different platforms
(Docker Desktop, rootless Docker) is not trusted, so nothing is followed or detected through it.

**New player IDs.** Filters hold Plex client IDs, and Plex gives an app a new one when it is reinstalled or signed in
again (newer Plex apps appear to use 24-character lowercase IDs; older builds and most other apps use UUIDs). On each play
the controller records the player's name, app and LAN address (from `/status/sessions`; webhooks carry no LAN
address) in `players.json`. A player on no sensor whose name, app and address all match a chosen player is followed as
that player: filters treat it as the chosen ID, and the log says so once. Requiring the address keeps two Apple TVs
with the same name and app in different rooms apart, and requiring the app keeps Infuse and Plex on one Apple TV apart.
A player that only shares a chosen player's name (and app, when both are known) is pointed out once per run with a
warning. The Sensors tab offers to add either to the sensors that watch the chosen player, or to leave it off
(`selection.dismissedPlayers`, which also stops following).

Buttons press on engine events or webhook-only events (`media.scrobble`, `media.rate`, `library.new`,
`library.on.deck`, `playback.started`, `device.new`, `admin.database.backup`, `admin.database.corrupted`). Without
Plex Pass, buttons that only use webhook events are marked "Needs Plex Pass" and don't press.

- **Several servers:** each server has its own controller; a state sensor is on while any server says so, and Nothing
  Playing only while all agree.
- **Ordering:** at each event, state sensors that turn off are updated before those that turn on, then buttons press,
  so Every State never shows two sensors on and a shortcut started by a press sees the new states.
- **Restarts:** sensors start from their saved state and keep it until Plex has been read (or 20 s pass), so a hub
  reconnecting early never sees Nothing Playing mid-movie.
- **Names** are cleaned to what the Home app accepts: letters, numbers, spaces and common punctuation, starting and
  ending with a letter or number.

### Presets

| Preset | Sensors |
|---|---|
| Simple | Media Playing (playing) |
| Simple + Credits | Media Playing (playing, except the credits) |
| Every State | Media Playing and Media Paused (both except the credits), Credits Rolling, Nothing Playing |

A preset is only these settings, so anything it makes can be edited or built from scratch. Every State's sensors are
grouped (`group: "states:<id>"`) because they depend on each other; the Sensors tab shows them under one header with
"Remove set", and a note when an edit means more than one, or none, could be on. A preset added to existing sensors
goes alongside them, or replaces them; a replacing sensor with the same name keeps that sensor's ID, so its Home
automations survive.

### Sensors or buttons: lab results

`tools/reliability-lab` runs the plugin in a real Homebridge against a simulated Plex server, with a HAP controller as
the hub and modelled Home automations driving virtual lights. Scripted run, 20 checks:

| Rig | Right | Failed |
|---|---|---|
| Buttons only | 14/20 | hub offline at a pause; rewind out of the credits; playback resumed during a Homebridge restart; a credits fade running into the next episode |
| Sensors only | 20/20 | none |
| Sensors, hub ignoring changes it sees on reconnect | 15/20 | the outage and restart cases, until the next change |
| One sensor and three buttons | 18/20 | pause and credits missed while the hub was offline |

A sensor's state can always be read again; a missed press is gone. So every preset uses sensors. Quick pause and skip
bursts produced no light changes on any rig: the debounce and credits latch absorb them before HomeKit sees anything.

## Fades in Apple Home

HomeKit has no transition time, so fades are Home automations converted to shortcuts: Set the lights, Wait 1 second,
Set again. An If step reads a sensor (for example "Credits Rolling Occupancy Detected is No") and stops the shortcut if
playback came back mid-fade. The Guide tab gives the steps and recipes. The plugin can't create Home automations.

## Plex Pass

| | With Plex Pass | Without |
|---|---|---|
| Pause, resume, stop, seeks | Instant | Instant |
| Play | Instant (webhook) | At the player's next report, up to 10 s |
| Credits | Markers, then the fallback | Markers already on the server, then the fallback |
| Webhook-only events | Available | Not available |

Plex Pass is read from `plex.tv/api/v2/user` at sign-in, at start, daily and whenever the settings page opens. The
last status is kept; a change is logged once and shown on the settings page until dismissed. Without Plex Pass the
webhook receiver doesn't start; when Plex Pass returns it starts without a restart, and the settings page offers to add
the webhook (it changes the user's Plex account, so it is never done silently). Sensors are never changed when Plex
Pass comes or goes, so Home automations keep working.

## Settings page

Plain ES modules (`app.js`, `guide.js`, and `model.js` for testable helpers), following Homebridge's light or dark mode.

**Setup:** sign in (Plex's sign-in page in a pop-up, or a code for plex.tv/link), choose servers, review Plex Pass and
webhooks, choose players, people and libraries (Movies and TV preselected), then a preset. Nothing is saved until the
last step. The last step also offers Intermission's own child bridge, on by default and only at first setup, since
moving sensors between bridges later re-creates them in Apple Home.

**Tabs:** Sensors (cards with a plain-language summary, drag to reorder, an editor per sensor with a Now playing
panel), Guide (automations for the presets in use first, with Home app screenshots), Settings (setup, credits,
webhooks, advanced, diagnostics with a live view of the kept log, reset).

**Sign-in:** a PIN from `plex.tv/api/v2/pins`, polled until it carries a token. Players combine the account's devices,
each server's device list and play history, and current sessions, most used first.

**Webhooks:** the account's webhook list comes from `plex.tv/api/v2/user/webhooks` (used by Plex Web, not publicly
documented). The page shows it, keeps every entry, and removes only what the user marks. The whole list is always
written back, and re-read afterwards; if a kept webhook went missing, the list is written again. Adding the webhook
also turns on the server's Webhooks setting when it's off. The address is this machine's IPv4 address on the server's
subnet (or a manual override) and ends in a random 128-bit key. The receiver rejects any other path (compared in
constant time), caps the body size, ignores payloads from other servers, and answers a GET on its path with
`{"app":"intermission"}` so the page can tell whether the port is free, Intermission's, or another app's.

**Child bridge:** `_bridge` is written as Homebridge's own "Use Child Bridge" does. After the restart the Sensors tab
shows the pairing QR code and code until the bridge is paired, read from HAP-NodeJS's own record of the bridge; the
setup URI is computed as `Accessory.setupURI()` does (checked in the tests).

**Restart banner:** at start the plugin records a fingerprint of the config it loaded. The page compares it with the
saved config and says whether changes are unsaved, saved but waiting for a restart, or running.

## Settings reference

| Setting | Default | Range |
|---|---|---|
| What counts as the credits | Mid-credits scenes count as playing | Or as credits; or final credits only |
| No credits marker | 95% of the runtime | Off, or 50 to 99% |
| Credits offset | 0 s | 0 to 120 s after the marker |
| Credits re-arm distance | 60 s | 20 to 600 s |
| Pause debounce | 1.5 s | 0 to 30 s, half-second steps |
| Stop hold (episodes, near the end) | 13 s | 0 to 60 s; movies and trailers wait 4 s at most, other stops 0.25 s |
| Trailers and extras | On | Off: they count for no sensor |
| Minimum item length | 0 (off) | 0 to 60 min |
| Safety re-sync | 5 min | 0 (off) to 30 min, only while the stream is down |
| Webhooks | On, port 32550, address detected | Port 1024 to 65535, or a manual address |
| Detailed logging | Off | |

## Storage and security

In `<Homebridge storage>/intermission/`, folder 0700 and files 0600, written atomically:

| File | Contents |
|---|---|
| `credentials.json` | Plex account token, per-server tokens for shared servers, username, `setupId` |
| `state.json` | This install's Plex client ID and webhook key |
| `plex-pass.json` | Last Plex Pass status and whether its change was shown |
| `running.json` | Fingerprint of the running config |
| `players.json` | Players seen playing in the last 90 days (name, app, LAN address, last play) and new IDs followed |
| `diagnostics.log`, `diagnostics.1.log` | The kept log, about 1 MB each |

Tokens never appear in `config.json`, logs, diagnostics or the settings page; the page only learns "signed in as".
Encrypting the token with a key on the same disk would add no real protection, so file permissions are the control.
Homebridge keeps a plugin's storage folder when the plugin is removed, so credentials carry a `setupId` that is also
in the plugin's config; a config without it means the sign-in is left over, and it is deleted. No analytics; the only
hosts contacted are plex.tv and the user's Plex servers.

## Logging and diagnostics

The normal log has start-up, connections, every sensor turning on or off with what was playing, commands, Plex Pass
changes, and errors with what to do. Detailed logging adds every Plex report and engine event, credits and intro ranges
and why, which sensors follow a playback and why not, debounced pauses, stop holds and session retries.

Everything, detailed lines included, is also kept in `diagnostics.log` whatever the setting, with titles, people,
players and command lines wrapped in invisible markers. **Diagnostics** in Settings builds one text file from the
setup, every sensor and the last 6,000 kept lines; tokens, the webhook key and public addresses are removed, and marked
values become "Title 1", "Player 1" and so on unless names are included.

## Lifecycle and errors

- Nothing connects to Plex until the platform is configured and signed in; sensors still exist so automations keep
  working.
- On `shutdown` the webhook server, websockets and timers are closed.
- Errors from Plex, the network, webhooks, websocket messages and timers are caught and logged; timer callbacks run
  through a guard, and a webhook port in use is a clear log error, not a crash.
- No environment variables; settings come from the config and the sign-in from storage.

`test/runtime.test.js` starts the plugin in a real Homebridge with no configuration, with only the platform
configured and with a full configuration before sign-in, and checks that it shuts down cleanly.

`test/scenarios.test.js` runs the whole platform on Homebridge's own API class against a fake Plex server and
plex.tv (`test/world.js`), one test per setup people are likely to have: with and without Plex Pass, plex.tv or the
server unreachable, a rejected sign-in, a server that restarts, moves or goes silent, several and shared servers,
people, libraries and Live TV, devices and same-named devices, 1.0 configs, restarts mid-movie and mid-pause,
autoplay, an app that is force-quit, media conditions, commands, changed sensors and damaged configs.

## Open questions

- Does a POST to `plex.tv/api/v2/user/webhooks` replace the whole list? The plugin always writes the full list.
- Does "Stop this shortcut" end a run early when a home hub runs the automation? It is offered in the Home app's
  shortcut editor.
- Does the server's `/accounts` name always match the user name in sessions and webhooks? People filters compare names.

## Attribution

The credits-aware approach comes from [homebridge-plex-credits](https://github.com/DavidD303/homebridge-plex-metadata/tree/credits-aware-playback)
by DavidD303, a fork of [homebridge-plex-metadata](https://github.com/davidmuzi/homebridge-plex-metadata) by
davidmuzi. Both are MIT licensed.
