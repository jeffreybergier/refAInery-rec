# Podcast journeys: automated checks and live HELM fixture

Run from `refAInery-rec` in the podcast integration worktree, with matching
`refAInery-noc`, `refAInery-helm`, and `refAInery-mess` siblings. Use Node
22.19+ with REC's locked dependencies installed and FFmpeg with its WAV and
libmp3lame encoders. The live fixture also needs OpenSSL. Neither mode reads the
user's subscriptions, PATs, or services.

## Automated, without a browser or VM

```sh
node tests/podcast-journey.mjs
node --test tests/podcast-journey-auth.test.mjs  # also runs under npm test
# or run both: node --test tests/podcast-journey.mjs tests/podcast-journey-auth.test.mjs
```

The runner launches `source/main.mjs` in a private temporary state directory and
uses NOC's actual authenticated module hub and both HTTP listeners. Its test-only
preload injects a clock and routes the synthetic publisher's feed and audio
requests to a loopback HTTP server. RSS/OPML ingestion, scheduled acquisition,
file validation, ordered sync, authorization, range chunks, mutations and
receipts go through production code. No publisher URL is used by a client.

- **RF-SYST-REC-POD-001:** 500 archived episodes initialize with no audio
  requests or listening history; a later News placement initializes the same
  source via HTTP 304. The test verifies independent device copies, bilingual
  notes without a read, offline bytes, a missed publication, deferred
  completion, a lost-reply lookup and idempotent retry, eviction exactly at the 24-hour deadline, a
  historical replay and release, mark-unread reacquisition vs. missing audio,
  rotation, unsubscribe, and notes and history on fresh projections.
- **RF-SYST-HELM-POD-001:** automatic oldest-first Up Next, short restart, long resume in both directions,
  an offline backward checkpoint, stale legacy queue rejection, ordered continuation,
  local snapshot exhaustion despite new arrivals, and an unavailable next item left unread.

The separate HTTP auth journey uses the same real stack, an inert asset shell
that enables `/api/context`, and two ephemeral PATs. It checks cache-scope
identity and equal podcast access on both PATs and the dedicated loopback
listener, rejection without side effects, independent revocation, receipt
retries, and authorized historical replay. It does not start the live UI
fixture or require a HELM build.

The two projections are **Node clients**, not HELM. They have separate cursors,
state and files; pause and natural-end events are synthetic, and their outboxes
are in memory. These checks do not verify real decoding/playback, real HELM
outbox or OPFS persistence, cross-module UI, iOS lock/background or Bluetooth.
Record those results per target in the actual UI run. The StrictDoc source
markers are in `tests/podcast-journey.mjs` and `tests/podcast-journey-auth.test.mjs`;
include both in the sibling spec's REC test inventory when publishing the trace
report.

## Live UI fixture

Build the **connected** HELM bundle from the matching sibling. Either the
ordinary bundle or the instrumented system-test bundle works:

```sh
(cd ../refAInery-helm && podman compose run --rm wasm-preview)
node tests/podcast-journey.mjs --serve

# Alternatively:
# (cd ../refAInery-helm && podman compose run --rm wasm-preview system-test)
# node tests/podcast-journey.mjs --serve --wasm ../refAInery-helm/build/wasm-system
```

`--wasm DIRECTORY` takes a complete already-built bundle. `--serve` does not
build or open any browser or VM. It prints the loopback browser URL, protected
HTTPS URL, and paths to the control socket, public fixture CA and private
`noc.profile`. No token is printed. Ctrl-C or SIGTERM stops the listeners and
REC child and removes the private directory. Ports, PAT and state are fresh on
restart; keep the fixture running for the whole UI test.

- **pw Chromium:** open the displayed Browser URL at `/`, not `index.html`.
  This is NOC's trusted-local listener; no login is needed. Use a fresh tab on
  the fixture origin. If Wi-Fi cannot be determined, opt into other networks or
  explicitly download an episode, then wait for the ready state before testing
  offline playback.
- **iOS:** build from the sibling HELM checkout with
  `podman compose run --rm -e HELM_FILE_FIXTURE=1 ios-preview`. This file-based
  fixture build includes the same media and podcast code and resources as the
  normal build, so use it for playback checks on the approved disposable
  device/VM. Follow the sibling HELM README's file-based fixture section to
  provision the generated `noc.profile` and `fixture-ca.pem` and reverse-forward
  only the protected port to the guest's `127.0.0.1` at the **same port**. Use a
  private provisioning channel; don't dump the mode-0600 profile or put the PAT
  in command arguments, logs, screenshots, URLs, or source. Discard the fixture
  profile and disposable session after testing.

REC starts with both News and Podcasts subscribed to **Signal Workshop** in
**Field recordings**, two played archive items, and the four unplayed items
below. Live-only MESS and FLOOR data come from HELM's synthetic fixture; use
those panes for module-switch checks without connecting real services.

| Episode | Enclosure | Use |
| --- | --- | --- |
| Dawn Dispatch | 25 s WAV | Short completion |
| Bridge Report | 25 s MP3 | Notes, rotation, expiry, historical replay |
| Long Crossing | 600 s MP3 | Pause, seek, handoff and module switching |
| Lost Signal | MP3 URL returns 404 | Unavailable Up Next or offline miss |

Audio is generated locally by FFmpeg from modulated, speech-like tone bursts;
there is no recorded speech or music.

### Controls

Use the printed `Control socket` path; it is a mode-0600 Unix socket inside the
private fixture directory, not a browser/guest API. For example:

```sh
CTL=/tmp/podcast-journey-XXXXXX/control.sock  # substitute the printed path
ctl() { curl -fsS --unix-socket "$CTL" "$@"; }
ctl http://fixture/inspect
ctl -X POST 'http://fixture/offline?client=browser'
ctl -X POST 'http://fixture/online?client=browser'
```

| Control | Effect |
| --- | --- |
| `GET /inspect` | Clock, per-listener online state, publisher counts, REC files, config/queue version and episode metadata/read/position/expiry. No auth material or device storage. |
| `POST /offline` / `POST /online` | Return REC 503 / resume REC requests for both listeners, or use `?client=browser` or `?client=ios`. Shell assets and account handshake stay available. This is a deterministic REC outage, not OS airplane mode or a browser network disconnect. |
| `POST /expire` | Advance REC past all committed named-episode deadlines. Wait for the background sweep (about a second); audio in active sessions may be pinned. Unread episodes do not expire. This does not change either device's clock. |
| `POST /clock?offsetMs=-86370000` | **Before** marking an unread item played, put REC 24 h minus 30 s behind the device clocks. The resulting deadline is ~30 s after that commit in real time so device eviction can be observed without changing OS clocks. Requires host and guest clocks to agree. `POST /clock?offsetMs=0` restores normal wall time; keep it skewed until deadlines are confirmed if observing REC and device expiry together. |
| `POST /rotate` | Remove Bridge Report from the RSS listing while leaving the enclosure available for historical replay. Rotate before removing the last subscription. |
| `POST /unsubscribe-podcast` / `POST /unsubscribe-news` | Atomically replace the specified OPML with an empty collection. Inspect retained history and notes on a fresh profile. Restart the fixture for a new library. |

For UI evidence, check that Up Next starts with Dawn Dispatch then Bridge Report.
Pause midway through Dawn, sync, and verify another platform starts it at zero.
Check shared News/Podcasts state after both short episodes finish. Pause Long
Crossing midway and verify cross-device resume in both directions. Use the
per-client outage gate to test offline pause/seek or finish before Lost Signal.
Check notes alone do not mark played, switch modules during playback, and record
which iOS lock/background/Bluetooth controls the test device actually supports.
Expiry, replay and unsubscribe can be tested separately from a fresh fixture.
