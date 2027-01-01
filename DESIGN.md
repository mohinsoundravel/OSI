# OSI Monitor — Design

## Goal

Surface **new or escalating** hazards that matter to the configured watch zones (default: Tamil Nadu and the Indian subcontinent), including when the dashboard is closed, while making it impossible for the monitor to fail silently.

This is a personal context and cross-checking tool. It is **not** a primary warning system: the official SACHET app and cell-broadcast SMS reach people faster and do not depend on GitHub.

## Architecture

```
                 ┌──────────────── GitHub Actions (every 15 min) ────────────────┐
 SACHET (CAP) ──▶│                                                                │
 Open-Meteo  ──▶ │  poller/index.mjs                                              │──▶ Telegram: alerts (with
 GDACS, USGS ──▶ │  fetch ─▶ normalize ─▶ rules ─▶ de-duplicate ─▶ filter ─▶ notify│    feedback buttons), 07:00
 FIRMS, GDELT ─▶ │                         │                     (overrides, mutes)│    digest, Sunday review
 WRD, OpenSky ─▶ │                         │                                      │──▶ healthchecks.io (heartbeat)
 AIS, CelesTrak ▶│                         └─▶ data branch: latest.json, events.json, state.json,
                 │                             fires.json, news.json, tle.json, weekly-log.json, briefs/
                 └────────────────────────────────────────────────────────────────┘
                                                   │ public raw.githubusercontent.com
 Browser dashboard ◀── live: USGS, GDACS, EONET, Windy, RainViewer, NASA GIBS, Esri
                   ◀── poller: alerts, cyclones, sea, fires, news, flights, ships, satellites

 CI on every push: syntax and import checks ─▶ poller tests ─▶ headless-Chrome test ─▶ publish `site` branch (Pages)
```

**Split of responsibilities**

| Concern | Where | Why |
|---|---|---|
| Base map | Browser, streamed tiles | Esri World Imagery (+ Esri reference roads and places for Hybrid) or Esri Dark Gray (CARTO's free tiles now require a key), as Web Mercator XYZ tiles. A quadtree picks tiles per frame (split while a tile would exceed 256 px on screen, with horizon and frustum culling). Meshes are built relative to each tile's centre to avoid float32 jitter near the ground; a missing tile shows its nearest loaded ancestor cropped, then cross-fades. Requests are capped (10 desktop, 6 phone), aborted when a tile leaves view, and textures are evicted least-recently-used (360 / 180). Markers and lines are lifted above the surface by a factor that shrinks with eye altitude, so they sit on the imagery up close. |
| Rendering | Browser | Full display rate while the user is dragging, zooming or flying, at most 30 frames a second once the view has been still for 1.5 s. Render resolution starts at the screen's density (capped at 2) and drops in 0.25 steps, never climbing back, after two consecutive 1.5 s windows averaging over 26 ms a frame while moving; multisampling only below 1.5x density. Fly-to uses a critically damped spring (eases in, no overshoot). Hover picking pre-tests every marker against the pick ray with plain arithmetic and projects only the few near it. |
| Weather overlay | Browser, streamed tiles | RainViewer radar (512 px tiles, zoom 7 max, latest of 13 ten-minute frames), NASA GIBS IMERG 30-minute rain rate and Himawari band 13 infrared (zoom 6 max). Requested one level coarser than the imagery, through a per-source token bucket (RainViewer allows 100 requests per minute per IP). A new frame keeps the previous one visible until it loads. Sources, formats, CORS and zoom limits were verified from a GitHub runner with the `diagnose` task. |
| Satellites | Poller TLEs (CelesTrak `active`, ~16,000), propagated in a Web Worker | Keyframes every 10 s for all satellites off the main thread, interpolated ~30 times a second into the GPU buffer; the selected satellite is propagated exactly. satellite.js for the worker is served from `src/vendor` (same SHA-384 as the upstream npm build). CelesTrak asks clients not to download more than every two hours, so the poller republishes TLEs every 6 hours.. |
| Flights | Poller snapshot, projected in the browser | OpenSky only allows its own site to read its API from a browser (CORS), so the poller fetches it every 30 min (4 of ~400 free daily credits per request) and the dashboard dead-reckons each aircraft along its track. Emergency squawks in zones also alert via Telegram. Flights are an auxiliary source: failures never trigger degraded notices. |
| SACHET (flood, heat, dam, cyclone) | Poller | Feeds send no CORS headers; a browser cannot read them. |
| River-rise and heat-wave signals | Poller | Needs batching, state and baselines. |
| Ships | Poller, projected in the browser | AISStream is a WebSocket API with a key, so the poller listens for 45 s per run (zero-dependency RFC 6455 client in `poller/lib/ws.mjs`, size-capped), merges with ships heard in the last 3 hours and publishes `ships.json`. Auxiliary: failures never page. |
| Reservoirs | Poller | Official daily WRD figures, compared with the previous day's page; drives dam-release alerts. Daily history is kept in `reservoir-history.json` (400 days), backfilled from dated pages four days per run; days the site cannot serve are remembered and skipped. |
| Live players | Browser | YouTube (privacy-enhanced, channel live embed) and Windy players, framed only on tap; CSP `frame-src` allows just those two hosts. |
| District rain | Poller | 56 gazetteer districts in one batched Open-Meteo request for the ECMWF IFS 9 km model, hourly (each location counts toward the free daily quota). Very heavy (115.6 mm/day) and extremely heavy (204.5) forecasts become derived alerts. The model was chosen by backtest (below). |
| Telegram commands | Poller | `getUpdates` once per run with a stored offset (messages and button taps); only the configured chat is answered, at most five replies per run, plain text. |
| Cyclones | Poller | GDACS event list each run, filtered to current North Indian Ocean storms; each storm's geometry (about 200 KB) when GDACS issues a new episode, retried on later runs until it returns a track (the previous episode's geometry stands in). Track points are the centres of GDACS's point circles, with intensity from the segment starting there; landfall is the first crossing of the forecast track with a 37-point Indian coastline, time interpolated along the segment. |
| Sea state | Poller | One batched Open-Meteo Marine request for 11 offshore points, hourly; one coast-wide alert per severity and day. |
| Fires | Poller | FIRMS' keyless 24-hour South Asia VIIRS files from three satellites, low-confidence rows dropped, merged on a ~1 km grid (strongest kept), capped at 8,000 rows in `fires.json`. |
| News | Poller | One GDELT DOC request an hour (shared runner addresses get HTTP 429, so it retries twice with backoff), English and Indian sources only, placed by the most specific place in the headline (TN district, city, then state; ambiguous names such as Erode need "in/at/near"), near-duplicates merged. Never alerts. |
| River forecast check | Poller (`verify.mjs`) | A record per point and peak date when an alert is sent (alerts from before the check were seeded from their text). Settled the day after the peak from the 7 past days each flood request returns: the highest value within a day of the peak against the alert's threshold (7-day mean x `flood.ratioMedium`, or the warning level): happened; 30% or more above the mean: partly; else missed. Peaks older than that window are marked unverifiable. Kept 60 days. Measures forecast consistency against the model's analysis, not gauge truth. |
| Your sky | Browser only | The viewer's location (rounded to 0.01°) stays in localStorage. `pass-worker.js` searches the next 36 h in 30 s steps for naked-eye satellites (CelesTrak `visual` ids published with the TLEs, plus ISS, Tiangong, Hubble): elevation ≥ 10°, Sun ≤ −6° at the observer (low-precision solar position), satellite outside Earth's shadow cylinder; edges refined to ~2 s. Checked against Skyfield (DE421) for an ISS pass over Theni: rise, culmination and set within 1 s and 1°. Passes visible for under ~30 s can be missed. Aircraft come from the flight snapshot projected along track, so they are a heads-up, not a radar. |
| Regional aircraft | Poller | adsb.lol point query (250 nm around central Tamil Nadu) every poll, merged by ICAO address into the published snapshot (newer position wins); the global OpenSky snapshot is kept in `flights-opensky.json`. adsb.lol sends no CORS headers, so browsers cannot call it directly. |
| Digest, review, brief | Poller | Each run updates a 14-day daily log; at 07:00 IST the digest goes out once a day; on Sunday the weekly review and a Markdown brief (`briefs/YYYY-Www.md`) built only from the log. |
| Notifications | Poller | Must work with the dashboard closed. |

## Sources

| Source | Data | Official? | Notes |
|---|---|---|---|
| NDMA SACHET | CAP 1.2 alerts via RSS | Official | IMD, state disaster authorities, INCOIS. Each CAP document is read once per identifier; one that cannot be fetched or parsed is retried for 24 h while SACHET shows as failing. Located by district name (see below). |
| Open-Meteo Flood API | GloFAS river discharge, 7 days back / 7 ahead | Derived | No return-period thresholds, so the default test is relative (peak vs 7-day mean) with an absolute floor. Per-point `warningDischarge` / `dangerDischarge` override it. |
| Open-Meteo Forecast API | Daily max temperature | Derived | Evaluated against IMD station criteria (below). |
| Open-Meteo Archive | 1991–2020 daily max | — | One-off monthly normals per heat point (`build-normals` task). |
| GDACS | Global disaster alerts (`SEARCH` endpoint, current events only) | Official | Orange/Red inside zones. Re-fires on escalation. The `MAP` endpoint now rejects requests. |
| USGS | Earthquakes M2.5+ (24 h) | Official | M4.5+ inside `usgs.zones` (Tamil Nadu by default); tsunami-flagged quakes inside any zone. A 2,200 km circle over India also covers Tibet, so it is not used for ordinary quakes. |
| GDACS geometry | Cyclone track, cone, wind swaths | Forecast (JTWC) | Rule `cyclone_track`: forecast track within `cyclones.withinKm` (400 km) of a sea point; 150 km tier is high. Once the closest approach is over 6 h past, only a later return or stall is alerted. GDACS level changes are left to the GDACS rule so one escalation is not sent twice. |
| Open-Meteo Marine | Significant wave height | Derived | Rule `sea_state`: WMO rough (2.5 m) medium, very rough (4 m) high, next 48 h. INCOIS high-wave alerts arrive through SACHET. |
| NASA FIRMS | VIIRS hotspots, 24 h | Observed | Rule `forest_fire`: at least `fires.minDetections` (3) inside a watched forest area; three times that is high. |
| GDELT DOC 2.0 | Headlines | Unverified | Dashboard, digest and weekly brief only. |

### Locating SACHET alerts

Verified against live SACHET data from a GitHub runner:

- CAP messages contain **no inline `<polygon>`**. Areas are LGD district codes plus a "Polygon URL" parameter.
- The polygon URLs return **HTTP 403** to automated clients.
- The English `areaDesc` reliably names districts ("Coimbatore, Dindigul, Madurai districts of Tamil Nadu"); some alerts name them only in the headline ("10 districts of Kerala").

So alerts are located by matching district names (areaDesc first, then headline) against a small gazetteer of Tamil Nadu, Puducherry and neighbouring districts (`poller/data/districts.json`), using approximate headquarters coordinates. Neighbouring Kerala, Karnataka and Andhra districts are included because rain there feeds Tamil Nadu rivers and dams (e.g. Idukki for Mullaperiyar and Vaigai). LGD codes are retained for a future code-based lookup. Positions are indicative, not boundaries. An alert that matches no district but whose `areaDesc` names Tamil Nadu or Puducherry is treated as state-wide and placed at a point inside that state.

CAP `Update` and `Cancel` messages remove the alerts they reference (a `Cancel` needs no `<info>` block, which CAP makes optional), so a revised nowcast replaces the original instead of duplicating it. Referenced identifiers are remembered for 7 days, so an original that could only be read later is not revived. An alert stays active until its `<expires>`; CAP makes that optional, so one without it is dropped five days after it took effect (`effective`, else `sent`, else when first read). Five days is the end of IMD's longest-lead warnings, the district-wise warnings for days 1 to 5; nowcasts and cyclone bulletins end far sooner, and a warning still in force is issued again under a new identifier.

### Severity policy

IMD issues rain and thunderstorm nowcasts several times a day, often tagged CAP "Severe". Passing that straight through would page the owner for routine weather. Rain and thunderstorm alerts are therefore scaled: routine → low (dashboard only), "very heavy" → medium (digest), "extremely heavy" or CAP "Extreme" → high. A CAP "Severe" rain or thunderstorm alert is also high when only its description says "extremely heavy" or red alert, unless that phrase is negated. The wording rules read English only, so a CAP "Severe" or "Extreme" alert whose headline is in an Indian script with no English words keeps the issuer's severity. Flood, dam release, heat, cyclone and tsunami keep the issuing agency's severity.

### Dam releases

There is no public machine-readable feed of dam releases in India. CWC publishes **weekly** reservoir storage bulletins, not release events. Releases are announced by state water resources departments and district collectors, and only sometimes through SACHET. The Tamil Nadu Agriculture Department republishes WRD's **daily** level, inflow and outflow for 19 dams; the poller reads it hourly and compares outflow with the previous day, so a gate opening shows up within a day.

The monitor therefore detects dam releases from SACHET alert text (dam, reservoir, shutter, spillway, crest gate, surplus release, outflow) and models river rise below dams with GloFAS. Coverage is partial by nature; this is stated rather than papered over.

### Heat wave criteria (IMD)

- Region threshold must be reached: 40 °C plains, 37 °C coastal, 30 °C hilly.
- Departure from normal 4.5–6.4 °C = heat wave; above 6.4 °C = severe.
- Independently of normal: actual max ≥ 45 °C = heat wave, ≥ 47 °C = severe.
- Must hold on **two consecutive days**.

IMD also requires the criteria at two stations in a subdivision; a single forecast point cannot satisfy that, which is one reason these alerts are labelled *derived*. Until normals are built, only the absolute criterion can fire.

## Alert lifecycle

1. **Candidates**: every rule emits alerts with a stable `key`.
2. **Baseline**: on the very first run, everything already active is recorded but not sent; a single "monitor started" summary is sent instead.
3. **De-duplication**: a key notifies once per 3-day window. Escalations (GDACS Orange→Red, river medium→high) produce a new key and notify again.
4. **Filter**: `ruleOverrides` (per-rule `minSeverity` or `enabled: false`) and `/mute <group> [days]` (at most 30) hold alerts back from Telegram; they are still recorded as events and shown on the dashboard. A mute never holds back a critical alert.
5. **Delivery**: critical/high as individual messages; medium (and critical/high beyond the first 7) as a digest, split on line boundaries into as many messages as needed; hard cap of 8 messages sent per run, the rest stay queued. The queue goes out by severity and, within one severity, cyclones first, then the newest warning (monitor notices keep their own order, after the warnings). A key counts as notified only once Telegram accepts its message. A failed send stays in `state.outbox` and is retried on later runs (after `retry_after` on a 429), prefixed "(delayed)", at most 12 times, and only while its alerts are still active: a message carrying an alert that has expired, been cancelled or left its source is withdrawn, and its other alerts are sent again in a new message with current text; a failure other than a 429 does not stop the other queued messages, and in a run where nothing gets through only the first failure counts as an attempt. A dry run or missing secrets keeps the queue (at most 100 messages). A given-up critical or high alert that is still active is queued again after a later send succeeds, at most 3 times. While a failed message is waiting, or a given-up alert is remembered in `state.undelivered`, the heartbeat pings `/fail`. Each message carries Useful / Noise buttons (callback data `fb:<u|n>:<10-hex id>`; the id maps to the alert keys in state for 21 days).
6. **Labelling**: every message states *Official* or *Derived (not an official warning)* and links its source.
7. **Review**: on Sunday, alerts fired in the last 7 days are counted per rule group with their ratings; a group with at least 3 ratings, half or more noise, gets a suggested config change or mute.

## Efficiency

- **Conditional requests** (ETag / Last-Modified) for feeds; unchanged feeds are not re-parsed.
- **CAP documents read once**, remembered for 7 days; unreadable ones are retried for 24 h first.
- **Batched coordinates**: one Open-Meteo request per API regardless of point count.
- **Parallel sources**, no dependencies to install: a run takes seconds; billing is per started minute.
- **Single-commit data branch**: rewritten each run, so the repository does not grow.
- **Schedule** at minutes 7, 22, 37 and 52 (top-of-hour schedules are the most delayed). Actions minutes are free on public repositories; a private repo would need 30-minute polling to fit GitHub Free's 2,000 minutes.
- **Heat baselines are incremental**: a 30-year download counts as about 780 calls against Open-Meteo's free 10,000/day, so a daily job builds missing stations and stops cleanly at HTTP 429.
- **River points are calibrated**: `calibrate-rivers` scans a 7x7 grid of GloFAS cells around each point and reports the cell carrying the river. Picks are reviewed by hand, because the strongest nearby cell can belong to a different river (at Karur it was the Cauvery, not the Amaravathi).

## Safety

### Reliability (silent failure is the primary risk)

- **Dead-man's switch**: each run pings `HEALTHCHECK_URL`; the external service alerts if pings stop (workflow disabled after 60 days without commits, GitHub outage, repeated crashes).
- **Degraded / recovered notices**: a source failing 3 runs in a row triggers one Telegram notice, and one more on recovery.
- **Silent SACHET feed**: a feed that answers (200 or 304) but lists no document not seen before for 12 h counts as a failing run with the error "no new official alert for N h (newest in feed: <date>)", so health, the watch runs and the degraded notice see it; the first new document recovers it. The longest gap seen in six days of polls was 7.5 h. The limit is a guess, not a guarantee: a genuinely quiet night can trip it (a false notice), and a feed stuck for under 12 h goes unnoticed. Each poll's log line also prints the newest item date and the feed response's status, Date, Last-Modified, Age and ETag, to tell a stale cached copy from a stale feed. The feed request sends `Cache-Control: no-cache`, so caches on the way revalidate with NDMA (still a 304 when nothing changed); no cache-busting query is added, which would defeat the ETag.
- **Total failure fails the job**, so GitHub also emails the repository owner.
- **Dashboard staleness**: poller output older than 90 minutes, or with a failing warning source (fires, news, flights, ships and satellites do not count), shows as *stale* rather than an empty "all clear".

### Input handling

- **XML**: no XML library; documents declaring a DOCTYPE or ENTITY are rejected outright, so XXE and entity-expansion attacks are impossible by construction. Only predefined and numeric entities are decoded.
- **HTTP allowlist**: the poller only fetches `https` URLs on known hosts. Redirects are followed by hand, at most 3, and each target is checked before it is requested, so a tampered feed or an open redirect cannot point the runner elsewhere.
- **Limits**: response size caps, timeouts, string length caps and control-character stripping on all feed text.
- **Rendering**: the dashboard HTML-escapes all external text; Telegram messages are sent as plain text (no markup parsing).

### Supply chain and secrets

- **Zero runtime dependencies** in the poller; Node built-ins only.
- **No third-party GitHub Actions**; checkout is a plain `git clone` with the job token. The only actions used are GitHub's own `upload-artifact` and `download-artifact`, pinned to full commit SHAs.
- **Least privilege**: CI has `contents: read`. The monitor's poll job, which parses untrusted feed data, also has `contents: read` only, so code running there (a parser bug, a poisoned upstream) has no write token to steal, not even by planting a git hook or a PATH entry for a later step. Its output goes as an artifact to a separate publish job on a fresh runner, the only one with `contents: write`: it runs no repository code, refuses unexpected file names, links, files over 20 MB and invalid JSON, and pushes the data or diagnostics branch with a fixed PATH and git hooks and fsmonitor disabled. The cost is one extra short job per poll. The maintenance workflow also has `pull-requests: write` and `issues: write`, used only by its final step (see Agents).
- **Secrets** (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `HEALTHCHECK_URL`, optional `MONITOR_CONFIG_JSON` and `GEMINI_API_KEY`) are passed only to the steps that need them and never logged; model API error text is stripped of the key before it is logged.
- **Dashboard**: Content Security Policy allows scripts from this site only; three.js, satellite.js, topojson-client and the world-atlas outlines are vendored in `src/vendor` with their integrity hashes, so the page loads no third-party code.
- **Release gate**: the site is published to the `site` branch by CI only after syntax, import, poller and browser tests pass. The browser test blocks every non-local host inside Chrome, so it tests the code, not the availability of outside services.

### Dashboard code structure

`src/app/` holds ES modules split from the former single `app.js` by a one-off tool that tracked every top-level binding: declarations stay at module top level; start-up code that depends on other modules runs in an exported `init()`, which `index.js` calls in the original order, so evaluation order did not change. The thirteen variables that several modules reassign live in `app-state.js`, because imported bindings are read-only. `scripts/check-syntax.mjs` verifies every named import resolves to an export and that `sw.js` caches every file.

### Privacy

The repository is public. Coverage is deliberately state-wide (all of Tamil Nadu: 20 heat stations, 12 river points, every district in the gazetteer) so the configuration does not single out any one place. The `MONITOR_CONFIG_JSON` secret overrides `config/monitor.json` and keeps a configuration out of the repository files, but it does **not** make monitored places private: the poller's outputs (`latest.json` on the public data branch, the dashboard, diagnostics) still show every river point, heat station and zone. Truly private points need a private repository and a private data source for the dashboard.

Public-repo safeguards: the Monitor workflow only runs on schedule or manual dispatch (which requires write access), never on pull requests; CI runs on pull requests without secrets and with a read-only token; published data contains no secrets, and the heartbeat URL is recorded only as its host.

## Agents

Three optional agents run on model APIs through their OpenAI-compatible endpoints, in fallback order: Google's Gemini free tier (`GEMINI_API_KEY`), then Claude Haiku 5.5 (`ANTHROPIC_API_KEY`, or a `CLAUDE_API_KEY` secret; $0.10 / $0.50 per million input / output tokens, so a brief costs well under a cent; the estimated spend is kept in state and Claude is skipped once it reaches `CLAUDE_BUDGET_USD`, default $4.50 of a $5 prepaid credit), then any other provider (`LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL`). Each request goes to the first provider that answers. GitHub's free models were the first choice, but GitHub retired that service on 30 July 2026. The rule-based monitor stays the system of record: agents add text to what it sends and never decide whether an alert goes out.

| Agent | When | Model (default) | Tools | Output |
|---|---|---|---|---|
| Situation brief | 07:00 IST digest and `/sitrep` | `gemini-flash-lite-latest`, else Claude Haiku 5.5 | Read-only views of this poll's data: active alerts, SACHET warnings, district rain, river flow, cyclones, sea and dams, news, quakes | Headline and up to six lines, each tagged official / forecast / observed / news and citing record refs |
| Alert verifier | Each new high derived alert (up to 3 a poll); none when an official or critical alert is waiting to be sent, which must not wait for a model | `gemini-flash-lite-latest`, else Claude Haiku 5.5 | The same read-only views | Corroborated, unconfirmed or contradicted, a one-line reason and the refs behind it, appended to the Telegram alert and stored on the event |
| Maintenance | Daily at 08:53 IST, only if a source has failed 6 polls (90 min) in a row | `gemini-flash-latest`, else Claude Haiku 5.5 | Failure record, a fresh probe of the upstream endpoint, read and list poller files, edit that source's own parser and the test fixtures, parse-only syntax check | Pull request with the fix (tests pass) or issue with the diagnosis; Telegram note with the link |

**Guards against made-up content.** Every data record a tool returns carries a `ref` (`rain:cuddalore`, `sachet:<id>`). The loop collects the refs the model was actually shown; a brief line or a verdict citing any other ref is dropped, and a brief with nothing left is discarded. A brief line's label must match what it cites (*official* only with a SACHET record, *forecast*/*observed* only with a data record; otherwise *news*). A corroborated or contradicted verdict needs an independent record: not an alert, not the record family the rule was computed from (a river alert cannot be confirmed by its own river record) and not a headline alone; otherwise it becomes unconfirmed. Output is plain text with fixed lengths, enumerated labels, and anything Telegram could make tappable (URLs, bare domains such as `t.me/x`, e-mail addresses, `@usernames`) removed.

**Untrusted input.** Feed text (SACHET headlines, news, upstream responses) reaches the model only as tool data, clipped, and the prompts say to ignore instructions inside it. The brief and verifier tools are read-only and make no requests, so the worst an injected instruction can do is distort one labelled line of text. The maintenance agent can edit code, so it is fenced more tightly:

- it may edit only the failing source's own parser in `poller/sources/` and test fixtures, one exact replacement at a time; never the shared libraries (the HTTP allowlist, the XML guard), workflows, tests or itself, and it cannot create files;
- three jobs on three fresh runners pass only a report and a patch between them. The agent job holds the model key but no GitHub token and never runs the code it edits (`node --check` only parses). The test job has no secrets and no token permissions. The publish job clones `main` afresh and applies the patch as data with `scripts/apply-agent-patch.sh`, which refuses any path outside the editable set on either side of the diff, any created, deleted, renamed or mode-changed file (including a rename implied by a header whose `a/` and `b/` paths differ), and any result other than in-place edits of allowed files, with git hooks and fsmonitor disabled. A first version ran all three in one job, where code from the test step could have planted a git hook or a PATH entry and read the token in the publish step; two reviewers found it before the agent was ever enabled;
- nothing is merged automatically. Pull requests opened by GitHub Actions do not trigger CI, so CI runs when the owner closes and reopens one.

**Budgets.** Free tiers allow a handful of requests a minute and change their daily limits without notice. The client keeps at least 4.5 s between requests, caps each agent per IST day (maintenance at most one request every 13 s; brief 12, verifier 40; maintenance 16 per run), and stops starting requests 150 s into a poll. Any refusal, timeout, HTTP error or rate limit throws one error type that callers catch and log, then carry on without the agent. Usage is published in `latest.json` under `agents`; prompts, data and the key are not. On the free tier Google may use requests to improve its models; everything sent is already public (alerts, news and this repository's code).

## Backtest (November 2026)

The rules were replayed against three 2024 events (Cyclone Fengal, 26 Nov to 3 Dec; south Tamil Nadu extreme rain, 10 to 15 Dec; the Chennai red alert, 13 to 18 Oct) and 20 routine monsoon days (1 to 20 Nov) as a noise check. The numbers below are from that first run; the replay now lives in `backtest/` (see Scorecard).

- **Rain.** Forecasts as issued 1 to 2 days ahead (Open-Meteo Previous Runs and Single Runs archives) scored against ERA5 daily rain at the wettest of five points around each district's reference point. The default model warned of 4 of 27 very heavy district-days, with 5 of its 9 alerts on days that stayed below heavy. ECMWF IFS 9 km warned of 12 of 27, with 1 such false alarm in 17 alerts, and was adopted. For Fengal it flagged Viluppuram, Cuddalore, Puducherry, Kallakurichi and Tiruvannamalai two days ahead; the default model flagged none of them. Sampling five points per district instead of one would raise ECMWF to 16 of 27 at 6 false alarms in 34 alerts and five times the API cost; not adopted. No configuration warned a day ahead of the October Chennai rain, and only one caught any of the December south Tamil Nadu event. The routine days produced no alerts in any configuration.
- **Limits of that test.** 27 events, mostly from one storm. ERA5 is a 25 km reanalysis and smooths local extremes: its wettest point in Tirunelveli district had 111 mm on 13 December, the day Oothu in that district gauged 540 mm. A model forecast at one point per district cannot see that kind of orographic rain; the SACHET feed is the warning for it.
- **Rivers.** No archive of GloFAS forecasts exists, so river flow was replayed as if forecast perfectly: a test of thresholds, not of lead time. Every damaging rise crossed them (Thenpennai near Cuddalore about 97 times its 7-day mean, Palar 62, Adyar 99, Thamirabarani 77, Vaigai 35). Real lead time is measured by the live forecast check.
- **Cyclone.** GDACS (JTWC) issued its first Fengal advisory at 23:30 IST on 29 November, 18 hours before landfall began near Puducherry (17:30 IST on 30 November); IMD's first bulletin on the system was on 25 November. The cyclone rule alerted on that first advisory, but the estimated landfall said Chennai, then Mamallapuram, and only moved to Puducherry once landfall was under way. Treat the landfall estimate as indicative.

### Scorecard

`backtest/record.mjs` (Backtest workflow, monthly or on demand) records the same events into compact fixtures on the `backtest-results` branch. `backtest/score.mjs` replays committed fixtures through the current rules with no network and compares them with `backtest/scorecard.json`, which also documents the measures; `npm test` fails when a rule change makes any of them worse. It uses the repo's `config/monitor.json`, not the private one.

## Diagnostics

`Actions → Monitor → Run workflow → diagnose` fetches raw samples of every source from the runner (which can reach sources a developer machine may not), prints them, and pushes the output to a single-commit `diagnostics` branch. It sends nothing and does not touch the data branch. Use it when a source's format or endpoint changes.

## Known limits

- Imagery is flat (no terrain or 3D buildings) and the camera always looks straight down; Esri imagery dates and resolution vary by area.
- 15-minute polling plus possible GitHub scheduling delays: suited to hour-scale hazards only.
- SACHET is reachable from GitHub's runners (verified), but its polygon files are not; locations are district-level approximations.
- District matching depends on English district names; an alert that names no known district and neither Tamil Nadu nor Puducherry only matches via real geometry, which SACHET does not currently provide.
- The Tamil Nadu state SACHET feed URL is unconfirmed; only the national feed is configured.
- River points sit on GloFAS's ~5 km grid. Small urban rivers (Adyar) are poorly resolved by a global model; treat their signals as indicative.
- On public repositories GitHub disables scheduled workflows after 60 days without repository activity. The healthchecks.io dead-man's switch reports this; re-enable from the Actions tab or push any commit.

## Next steps

1. Add per-point `warningDischarge` / `dangerDischarge` levels where they are known.
2. Tune thresholds from the weekly review once a few weeks of Useful / Noise ratings exist.
