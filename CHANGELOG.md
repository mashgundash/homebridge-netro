# Changelog

All notable changes to **homebridge-netro** are documented here.

## 2.0.3 – 2026-08-25

### Fixed

- **Restored the `supports-hap` keyword.** It had been removed in the previous
  release on the mistaken belief that declaring it alone marked the plugin as
  incompatible with Matter. It does not — it simply means no Matter badge is
  shown, which is correct here: Homebridge bridges HAP accessories to Matter by
  itself, and `supports-matter` is reserved for plugins that register Matter
  accessories of their own. Verification also requires at least one transport
  keyword, so removing it broke that check. No functional change.

## 2.0.2 – 2026-08-25

### Fixed

- **The plugin no longer advertises itself as incompatible with Matter.** The
  `supports-hap` keyword was declared on its own. The Homebridge UI treats any
  transport declaration as complete, so declaring HAP alone amounts to stating
  that the plugin does not support Matter — which is wrong: Homebridge 2.x
  bridges HAP accessories to Matter with no involvement from the plugin. Both
  transport keywords are now absent, which leaves the plugin neutral and still
  treated as HAP. Nothing changes in how it works.

## 2.0.1 – 2026-08-25

### Fixed — credential exposure

- **The device serial no longer appears in full in the logs.** On Netro's public API the serial
  *is* the account key: it is enough on its own to start and stop the watering. When no custom
  name was set, it was printed in the default log label at `info` level, and Homebridge logs are
  routinely pasted into GitHub issues. Every log path now prints `****` followed by the last four
  characters — enough to tell two controllers apart, useless to anyone reading the report.
  Reported during Homebridge verification.

  The accessory identity is untouched: UUIDs are still derived from the raw serial, so no paired
  accessory loses its room, its name or its automations. Only new installations that set neither a
  custom name nor a name on the Netro side will see the shorter default label.

## 2.0.0 – 2026-08-24

Full rewrite of the runtime. **Existing accessories keep their HomeKit identity**: the seed used
to derive a zone UUID (`netro-<serial>-zone-<ith>`) is unchanged, so paired zones keep their room,
their name, their scenes and their automations.

### Fixed — data loss and safety

- **A single failed API call no longer unregisters every accessory.** Pruning is now fail-closed:
  a device that did not answer is never used as evidence that its zones are gone, and an accessory
  has to be reported missing twice in a row before it is removed.
- **Turning a valve off tells the truth.** `stop_water.json` stops the whole controller, not one
  zone, so every zone of the device is now reset together and the log says so. If the call fails
  after three attempts, HomeKit is given a communication error and the valve is deliberately left
  **on** — the previous version reported "Stopped" while the water was still running.
- **A failed start is visible.** Opening a valve that the API refuses now returns a HomeKit error
  instead of silently snapping the tile back off.
- **A cycle that runs past midnight stays open in HomeKit.** Netro files a schedule under the local
  date it started on, and the running schedule was only ever asked for over the current day: a
  cycle from 23:50 to 00:10 vanished from the answer after midnight, so the valve was shown as
  closed and the end-of-cycle timer was cancelled while the water was still running.
- **Switching off a valve that is already closed no longer cuts the zones that are watering.**
  `stop_water.json` carries no zone and stops the whole controller, so a scene switching several
  zone tiles off, or a second tap on a tile already off, used to stop the zones that really were
  running. The device-wide stop is now only sent for a valve HomeKit shows as open or in use.
- **A command is no longer undone by a poll that was already in flight.** A zone opened from the
  Home app while the running schedule was being read was closed again by that answer, which had
  been produced before the valve moved: `water.json` had succeeded, the water was running, and
  HomeKit showed the valve shut with its timer cancelled. Answers are now matched against the
  commands issued while they travelled, so a late one is discarded rather than applied.
- **The plugin recovers on its own.** Discovery used to happen twice in the first three seconds and
  never again; a DNS hiccup at boot left the plugin inert until a manual restart. Discovery and
  polling are now the same loop, with a 5 s → 10 s → 30 s → 60 s → 15 min backoff.
- Every HTTP request settles within 10 seconds, whatever the failure. A connection dropped in
  the middle of a response emits neither an end nor an error and never fires the socket timeout:
  such a request used to stay pending forever, and because discovery and polling share one chain,
  a single reset silently stopped the plugin until Homebridge was restarted.
- Accessories are only ever removed after two consecutive confirmations, and only when the device
  that owns them said so itself. An accessory whose device is simply absent from the configuration
  is reported in the log and left alone (see the review section below).
- `engines.homebridge` accepts the Homebridge 2 betas. A plain `^2.0.0` range excludes every
  pre-release, so the plugin declared itself incompatible with the 2.0.0-beta builds it is
  actually installed on.

### Fixed — after an outside review

The first review by someone other than the author. Everything below was reproduced by running the
code before it was changed, and each fix is held by a test that was checked to fail without it.

- **An incomplete zone list no longer unpairs a valve.** `info.json` announces its zone count next
  to the array; when the two disagreed, the missing zones were treated as removed and unregistered
  two polls later, taking their room, scenes and automations with them. Same for an answer whose
  zone identity is not in its usual form: nothing is removed on a pass like that.
- **A serial mistyped in the settings no longer destroys pairings.** It is indistinguishable from a
  device the user removed, and the accessories were deleted automatically. They are now reported
  and left alone; zones a reachable controller no longer lists are still removed, because that has
  evidence behind it.
- **A zone index is used exactly as the API sends it.** Normalising it first would have rewritten
  `"03"` as `"3"` and produced a different HomeKit identifier than the published 1.x.
- **`WATERING` with no executing zone is a contradiction, not a closed valve.** The valves used to
  be shut in HomeKit on the strength of it. The same goes for an executing schedule with no
  readable end time, which was given sixty seconds and closed a half-hour cycle almost at once.
- **A two-hour cycle started in the Netro app is no longer shown as finished after 61 minutes.**
  The HomeKit ceiling applies to the displayed duration, not to the deadline being tracked.
- **A command is no longer undone by an answer that left before it.** The whole snapshot is
  discarded, `info.json` included, not just the part read last.
- **A local error after an accepted start is no longer reported as a refusal**, and a HomeKit
  update failing after an accepted stop no longer sends a second device-wide stop — which would
  have cut a cycle started in between. Commands to one controller are also serialised, so two of
  them can no longer come back in the wrong order.
- **One failed write of the accessory cache no longer stops the plugin for good.** The next poll is
  armed whatever happened during the pass, and what could not be saved is kept for the next one.
- The response size ceiling counts bytes rather than string units, an exhausted quota is held until
  the next UTC midnight rather than for an arbitrary hour, and "yesterday" is a calendar day — on
  the two days a year the clocks change it was off by one.
- Zone names keep every alphabet, not only Latin-1, and symbols that are not letters are dropped.
- The `No Watering` switch always comes back off, timers and deadlines are dropped along with the
  zone they belong to, a soil-moisture reading that failed is retried in 30 minutes instead of
  being published as current for six hours, and a soil sensor that answers with an empty window is
  no longer left unresponsive.
- API v2 is refused with more than one device configured: it sends the account key instead of the
  device serial, so two controllers would receive byte-identical commands and nothing would say
  which garden gets watered.

### Security

- **The example serial shown in the settings screen and in both READMEs was a real device serial.**
  Under API v1 that serial *is* the key, and it authorises `water`, `stop_water`, `no_water` and
  `set_status`. It would have been published inside the npm tarball. Every occurrence has been
  replaced by an obviously fake one. A device serial cannot be rotated, which is precisely why it
  must not be distributed.

### Fixed — correctness

- HTTP status codes and the Netro `errors[]` array are read: an invalid key, an exhausted quota or
  a 502 are now reported with their real code and message instead of "Invalid JSON".
- The daily quota (2000 calls per device) is tracked from `meta.token_remaining` **per device**,
  logged hourly, and honoured: polling slows to 15 minutes below 200 calls left, and a device that
  answers error 3 has its own calls suspended until reset without silencing the other devices.
- A Netro field reported as `null` is no longer published as a measurement of zero: an absent
  soil reading used to show 0 %, 0 °C and a 0 % battery raising a low-battery alert.
- The serial number is trimmed once, at load: a stray space no longer left polling silently dead.
- The account API key is only ever sent on V2. The Settings UI hides that field when V1 is
  selected but keeps its value in `config.json`, so trying V2 and switching back used to leave a
  key behind that made every V1 call fail with `Invalid key`.
- `Expose only these zones` accepts both `[3]` and `["3"]`, and a list that matches nothing is an
  error that publishes and removes nothing, instead of silently exposing every zone.
- Watering durations are clamped to the 1-60 minute range HomeKit actually supports.
- A duration set from the Home app survives a restart instead of being overwritten by the config.
- Characteristics are initialised with `updateCharacteristic`, so start-up no longer fires the
  `onSet` handler and can no longer send an unwanted `stop_water`.
- `Remaining Duration` is computed on read instead of being written once and left frozen.
- Responses are decoded as UTF-8, so an accented zone name can no longer be corrupted.
- Zone names are checked against the HomeKit naming rules before use, accents included.
- A zone without a usable `ith` index is skipped with an error instead of colliding with every
  other zone on a single identifier.

### Added

- **Watering started outside HomeKit now shows up.** When the controller reports `WATERING`, the
  running schedule is read and the right valve is switched on with its real end time.
- **Controller state**: an `Enabled` switch backed by `set_status.json`, and a `No Watering` switch
  backed by `no_water.json`. The suspension switch turns itself back off because the Netro API
  offers no way to cancel a suspension.
- **Estimated soil moisture per zone** from `moistures.json`, published as a humidity sensor on the
  zone accessory and only when Netro actually has a value.
- **Whisperer soil sensor**, detected at runtime through `sensor_data.json`: soil moisture,
  temperature, sunlight (kilolux converted to lux and capped at the HomeKit maximum) and battery.
  No service is created until the endpoint has returned a usable measurement.
- Accessory information is filled in: manufacturer, model, per-zone serial number, firmware and
  hardware revision read from `info.json`.
- Devices that report `OFFLINE` or `POWEROFF` are shown as *Not responding* in the Home app for
  as long as they stay unreachable, and raise a status fault for Eve, Controller for HomeKit and
  Home+. A controller asleep (`SLEEPING`, normal for a battery-powered Pixie) is reported as on,
  not off.
- Zones disabled in the Netro app are marked *not configured* rather than removed.
- Two read-only characteristics for third-party controllers: the watering mode of a zone
  (`SMART` / `ASSISTANT` / `TIMER`) and the controller status.
- Optional `layout: "grouped"` publishing one irrigation accessory with linked valves. **Off by
  default**: it uses different identifiers, and the per-zone accessories are left untouched so that
  switching back restores them.
- Optional support for API v2 (account API key). Untested by the author; v1 remains the default.

### Removed

- **Lapland S1 support.** The Netro public API exposes no lamp endpoint, in v1 or v2 — the device
  type, the empty accessory it created and the README claim are gone.
- The `sensor` and `lamp` device types no longer register an accessory with no service at all.

### Packaging

- Requires Node 22 or 24 and Homebridge 1.8 or 2.x.
- Full MIT licence text, explicit `files` list, `author`, `publishConfig`; dead `homebridge` and
  `changelog` fields removed.
- Settings screen rewritten: no more validation error on a device nobody created, no more defaults
  written into `config.json` as a phantom device, sentence case, sliders with real bounds, and a
  header explaining where to find the serial.
- The version in the log is read from `package.json` instead of being hard-coded (it said 1.1.4
  while the package was 1.2.2).

### Upgrading from 1.x

- Zone accessories are reused as they are. Nothing to re-pair.
- The polling interval is raised to at least 300 seconds (default 600). At the old default of 60 s
  a single device consumed 72 % of the daily quota.
- Two new switches appear per controller, plus a soil moisture sensor per zone where Netro provides
  an estimate.
- If your configuration used `"type": "lamp"`, it now falls back to automatic detection.
- A Whisperer paired with 1.x keeps its HomeKit identity even if it has not uploaded a reading
  for several days. Releases before 2.0.0 stored no device serial on that accessory, and a late
  fix was needed to stop the new pruning logic from treating it as a leftover and unpairing it.

### What is covered by tests, and what is not

The irrigation controller could not be powered on while this release was prepared, so it is
honest to say exactly what has been exercised.

- **Verified against the live Netro API**: reading `info.json`, the shape of the error envelope
  (which arrives with an HTTP 400), the daily quota block of `meta`, and the 2000-call limit.
- **Verified by unit tests with a substituted HTTP client** (`npm test`, no dependency required):
  starting a zone (`water.json` receives the right zone and duration), a refused start, a network
  failure while starting, stopping a zone (`stop_water.json` resets the whole controller), a stop
  that fails three times in a row — the case where the valve must stay open in HomeKit — the
  end-of-cycle timer, `no_water.json`, `set_status.json`, the fail-closed pruning, the quota
  suspension, and the soil-moisture backoff. Added after an outside review: a cycle spanning
  midnight, a device-wide stop refused for a valve already closed, and a command issued while a
  poll is in flight — both while the grace window is open and after it has expired.
- **Verified by unit tests with a substituted `https.request`**: the HTTPS layer itself, which the
  tests above replace wholesale. A response cut off mid-body, a socket timeout followed by a reset,
  a body over the size ceiling, and a well-formed answer — the point being that every one of them
  settles, since a request that stays pending is what used to leave the plugin inert.
- **Verified by unit tests against the real POST serialisation**: the verb, path, headers and body
  of `water.json`, `stop_water.json`, `no_water.json` and `set_status.json`. Nothing covered that
  before, so a regression that stopped writing the body would have left the suite entirely green.
- Each of these tests has been checked to fail when the behaviour it protects is removed, by
  mutating a copy of the source and re-running the suite.
- **Not verified on hardware**: no watering command has ever reached a real controller. The
  `end_time` field returned by `water.json` is taken from the documentation; if it were absent the
  plugin falls back to "now + the requested duration".
- **Not verified at all**: the Whisperer soil sensor (none owned — no HomeKit service is created
  until the endpoint returns a usable reading), API V2 (no account key), and the `grouped` layout
  in a real Home app.

## 1.2.2 – 2025-08-14
- Stable release meta: ensure README & Full Changelog display on npm / Homebridge.
- Keep 1.1.4 runtime (stable) + EN-only UI (devices first, common settings second).
- Homebridge changelog pointers configured (`homebridge.changelog` + root `changelog`).

## 1.2.0
- Marked stable: English-only UI, devices array first, **ADD NETRO DEVICES**, **APPLY ZONES** wording.
- README/keywords refreshed for npm search; PayPal link added.

## 1.1.4
- **Discovery logs** added; `includeZones` **empty = all zones**; **stable UUIDs** preserved.
- Polling armed; clearer runtime messages.

## 1.1.3
- Fix: do not filter out all zones when `includeZones` is empty.

## 1.1.2
- Re-integrate complete runtime (auto-detection controller/sensor/lamp, timers, polling).
- Apple Home shows **zone name only**; accessories auto-pruned on zone changes.

## 1.1.1
- UI corrections: **DEVICE TYPE** dropdown restored; **ADD NETRO DEVICES** label updated.

## 1.1.0
- English-only cleanup; devices first, **COMMON SETTINGS** separate; clearer titles.

## 0.3.2
- Multiple products, per-device zone exposure; default durations in minutes.
- Auto-prune removed zones/accessories; improved search keywords.

## 0.3.1
- Fixes for npm README / changelog visibility.

## 0.3.0
- Move to TypeScript codebase and multi-device architecture.

## 0.2.0 / 0.1.x
- Initial releases; basic Spark control and manual watering.
