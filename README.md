# refAInery REC — feed reader

REC collects public RSS and Atom items for one reader. News and Podcasts share one library and read state. Reading on one device updates the others, even if one was offline. REC has no client-facing port. HELM on iOS and in the browser talks only to NOC.

See the sibling [capability map](../refAInery-spec/requirements/rec-capability-map.md), [News acceptance criteria](../refAInery-spec/requirements/rec-rss.sdoc) and [Podcasts V1 specification](../refAInery-spec/requirements/rec-podcasts.sdoc).

## Configuration contract

Under `REFAINERY_CONFIG_DIR`, `rec/subscriptions.opml` configures News and optional `rec/podcasts.opml` configures Podcasts. Both use the same OPML format. A never-configured collection can be absent without preventing the other from running. An intentionally empty `<body/>` removes only that collection's placements; a missing or malformed replacement does not clear its last good configuration. When a URL is present in both files it is polled once. Example only, not a default subscription:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head><title>REC</title></head>
  <body>
    <outline text="Technology">
      <outline text="Example" type="rss" xmlUrl="https://example.org/feed.xml"/>
    </outline>
  </body>
</opml>
```

Keep personal settings in the private, chezmoi-managed `rec/settings.json` outside this checkout. Subscription exports and module credentials stay in separate local files, excluded from both source control and chezmoi. The server keeps text and reading history in the private refAInery state directory when feeds rotate or subscriptions change. Client caches are bounded, credential-scoped and replaceable; unsent intentions are not cache entries.

When a feed joins or rejoins either collection, the next successful check (including a validated `304`) initializes the known backlog as read in both views. Initialization neither records listening nor schedules backlog downloads. Later arrivals start unread, even if their publication date is older. On upgrade, REC clears existing feed validators once so legacy News items can gain enclosure metadata even when the publisher has not edited the feed. This refresh respects backoff and does not reinitialize News or rewrite receipts.

### Podcast audio lifetime and replay

- Enclosures do not subscribe a source to Podcasts. A source that has only ever been in News can still show text and enclosure metadata, but neither automatic acquisition nor explicit Play fetches its audio enclosure.
- REC automatically acquires validated audio only for playable, unread items with an active Podcasts placement. Copies live in the private state directory under `rec/podcasts/`, not in SQLite. A read transition from either view (including completion or bulk read) gives existing audio on an active show 24 hours from REC commit; it does not start a new automatic transfer. Marking unread cancels the deadline. Repeated reads and receipt retries do not extend it.
- Removing the last Podcasts placement ends that retention immediately, even if News keeps polling the feed. REC drops unpinned copies and incomplete work, and re-adding the show does not revive the old retention period or let a late transfer publish. Notes, read state, listening history and receipts remain.
- Use **Play** in HELM to replay podcast history after expiry or unsubscribe. REC can reacquire a still-available enclosure for a source previously subscribed to Podcasts; it does not change read state, listening progress or the expiry deadline merely by serving bytes. An in-use copy can remain pinned for playback after expiry or removal, then is removed on release or after the idle session timeout unless it is still eligible for normal retention. Only REC contacts audio publishers.

## Run the module

Use Node 22.19+ with `node:sqlite`. Run `npm ci` here. Set both directory variables in the private launcher (on the workstation, the chezmoi-managed user service). They must be relative to the REC checkout, regardless of where Node starts. Missing or absolute roots are rejected. Example for two sibling directories:

```sh
export REFAINERY_CONFIG_DIR=../private-config
export REFAINERY_STATE_DIR=../private-state
```

Under the configuration root, create `rec/` mode 0700 and a private `module.key` file containing 32 random bytes encoded as 64 lowercase hexadecimal digits. Use a distinct key; never copy another module’s key. Point `moduleKeyFiles.rec` at the same key in NOC's private routes configuration and restart NOC when idle. No inter-module route grants are needed. `npm start` connects to loopback `REFAINERY_NOC_MODULE_PORT` (default 8001). State lives in `rec/library.sqlite` under the state root. Keep both directories private and run a single instance.

On the workstation the user service is `refainery-rec.service`. Replace either OPML file atomically with an owned UTF-8 file, not a symlink or group/world-writable file. Both are checked between collection rounds; `systemctl --user reload refainery-rec.service` requests an immediate recheck. Open **HELM → REC**. The factory reading room receives library changes automatically. HELM cannot ask REC to fetch feeds.

In `rec/settings.json`, set `refreshIntervalMinutes` to an integer from 1 through 1440 (default 15). Edit the source, preview the diff and apply this target. REC reloads the file between collection rounds or on SIGHUP. A change reschedules successful feeds from their last success, not from the edit time. Failures retain their independent backoff and Retry-After deadlines. Missing or invalid settings retain the last valid interval across restarts. Keep `module.key`, `subscriptions.opml` and `podcasts.opml` out of Git.

Publishers must supply UTF-8 RSS/Atom; feed responses are limited to 4 MiB. REC uses the first usable supplied full content or summary. It never fetches an article page or an external Atom content source. Titles and previews are plain text. Item identity is scoped by subscription URL and uses publisher ID, then link, then the historical title/date fallback (including the old body fingerprint if untitled). Updating a conversion does not change that identity; a publisher changing the inputs of a fallback fingerprint still can.

The server retains text versions and receipts; monitor disk space and back up SQLite consistently. HELM hydrates the newest 256 texts in batches of up to eight, and fetches older articles on demand. Its 128 MiB text budget excludes a pinned selection. Visible image references go through REC; only bounded JPEG/PNG responses are returned. Text remains available without the image. A bulk mark-read uses the displayed revision and may be rejected if the library changed; check the updated list and retry rather than silently marking new arrivals.

## Podcast module wire

`rec.sync` includes `newsStatus`, `podcastStatus` and the global `queueVersion` on the config row. `status` summarizes both: `invalid` takes precedence over `configured`, then `setup`. Source `active` is the union of `newsActive` and `podcastActive`; the corresponding `*Known` flags remain set for history. `title` and `folders` are News labels; `podcastTitle` and `podcastFolders` are independent. Existing `rec.read` bulk scopes accept these folder IDs as well as canonical source IDs.

Item rows include enclosure metadata (`audioRef`, `audioMime`, `audioBytes`, `durationMs`, `artwork`, `season`, `episode`) and state (`readAt`, `expiresAt`, `eligible`, `positionMs`, `listenedAt`, `completedAt`, `queueIndex`). Times and positions use integer milliseconds; `queueIndex` starts at one. Blank strings or zero represent absent references or numbers. Publisher audio URLs remain private; scoped artwork is served by `rec.media` using `id` and `asset` without the document selector.

NOC's `POST /api/rec/podcast` maps to `rec.podcast`, which takes `operationId`, `id` and an `action`: `checkpoint` accepts `positionMs` and an optional positive `durationMs` measured by the player for feeds missing duration (position must not exceed it); `complete` clears the resume position, removes the queue entry and sets read; `enqueue` and `remove` accept the displayed `queueVersion`; `move` also takes `beforeId` (empty for the end). Only a changed order advances the version. Stale edits conflict. Matching retries and `rec.receipt` return the original `{accepted:true,id,operationId,action,cursor,queueVersion}` acknowledgment. `rec.audio` reads normally retained chunks or reports pending/unavailable; it never starts an on-demand acquisition. Explicit `rec.play` can start one, and uses a playback `session` to pin bytes until release (`{id,ref,session,release:true}`) or idle cleanup. Both use scoped item and enclosure references through NOC over the module connection, never a REC listener or a direct client request to the publisher.

REC records listening history independently of resume eligibility. Across video and podcast content, only items longer than eight minutes with a position strictly inside 10–90% of duration retain a bookmark. Startup republishes corrections for old ineligible positions. HELM derives Up Next from unread episodes of active shows, oldest first; legacy queue mutations and indices remain on the wire for older clients only.

## YouTube media integration

REC checks YouTube metadata on a four-hour schedule independent of RSS and connected clients. Catalog reads never schedule collection. The former `refresh` control is rejected; REC owns provider retries and throttle deadlines. Explicit downloads, playback history and file operations remain separate.

The REC media wire is defined in the sibling [V1 wire contract](../refAInery-spec/requirements/media-wire.md). RSS cursors and receipts are unchanged. REC uses the same SQLite database, but catalog snapshots and media command receipts are separate. Completed files, incomplete work and artwork live under `rec/media/` in the private state root; `completed` and `work` must be on the same filesystem. The service holds an exclusive state lock and opens media reads only through its existing NOC connection.

The provider checks `rec/youtube.cookies.txt` under the private configuration root, outside media storage. The private Netscape jar must include current, secure YouTube cookies for `www.youtube.com`: `LOGIN_INFO` and a supported signing cookie (`SAPISID` or `__Secure-1PAPISID`/`__Secure-3PAPISID`). Missing or invalid credentials do not prevent RSS, catalog browsing or retrieval of existing completed files. Do not provision real credentials until the cookie path is unconditionally excluded from chezmoi on every host. Test with synthetic fixtures and disposable roots. The integration branch needs the provider, catalog, acquisition and viewing worker modules in the test assembly; do not point a launcher or service at a test assembly.

REC fetches eligible YouTube artwork in the background, one image at a time, even with no clients connected. For available or availability-unknown videos without other artwork, REC requests `mqdefault.jpg` using the validated private video ID rather than an extractor-supplied URL. Private, restricted, deleted and unavailable videos do not expose artwork. REC reuses validated files in `rec/media/artwork/` across restarts. The catalog publishes `artworkId: null` until valid bytes are stored. `rec.artwork` reads the cache only.

A 404, 410 or invalid image starts successive waits of 5, 10 and 15 minutes. A fourth image-specific failure permanently retires that artwork ID. The private SQLite table `yt_artwork` records the state, failure count, reason and deadlines; restarting or refreshing does not reset them. A new identity has its own budget. Transport, account, rate-limit, ambiguous HTTP and local failures pause background fetching without spending image attempts. Provider retry deadlines take precedence.

## Document Read v1

- `rec.sync` with `format: "doc-v1"` adds a `document` descriptor to each item without changing its ID, `ref`, cursor or receipt model. `rec.bodies` returns `{ref,document}` per requested ref. Continue with exactly one ref and both `revision` and `offset`. Offsets are UTF-8 bytes; pages stop at a scalar boundary within 64 KiB. Responses stay within 1 MiB of serialized JSON by returning descriptors for entries that cannot fit with their first page. Bodies over 2 MiB or beyond conversion resource limits are `oversized`, not truncated summaries; link-only is `unavailable`.
- The `rf-md-1` conversion uses a bounded, filtered HTML/XHTML tree; text inputs are escaped literally and exact preformatted samples use fenced blocks. Conversion does no I/O. Media requests with `ref` must match the current item, document declaration and original asset map; they still go through the existing public-address, size and image-format checks. Prior V1 text refs are immutable and remain readable; their old media refs are not accepted. The document routes are separate from the YouTube media catalog.
- Existing body rows and receipts are preserved. The first V1 startup clears old feed validators and queues an unconditional refresh within the existing collection limits and backoff. Legacy refs are still readable on legacy routes but are not V1 documents. If the publisher no longer supplies the content, the legacy representation remains available without being relabeled. Legacy body responses keep the smaller 256 KiB text limit for existing clients.

## Development contract

- Same server conventions as NOC/MESS: Node.js ES modules, SQLite, `source/` for production and `tests/` for isolated `node:test` fixtures. Use a separate temporary config, state and transport for tests; never fetch live user subscriptions in a test.
- Use the existing NOC v2 module protocol and HELM shared C interfaces. Keep transport outside parsing and storage. Persist an explicit desired state, e.g. `{ operationId, id, read: true }`, never a toggle. Validate exact identifiers, types and bounds before writing. Keep the receipt, state and change atomic.
- Preserve authentication and readable data on failure. Never commit personal settings, OPML, credentials, runtime databases or replicas.

Run `npm ci`, `npm run check`, and `npm test` here for standalone checks. Node 22.19+ loads the erasable `.mts` policy modules directly; `npm run check` type-checks them without emitting build artifacts. The HTML parser, conversion and Markdown serializer packages are exact-pinned in `package.json` and the lockfile. Run `npm run test:documents` with the sibling SPEC worktree for the shared byte, conversion, migration and hostile fixtures.

To run just the REC podcast regressions from this checkout:

```sh
node --test tests/podcast-library.test.mjs tests/podcast-audio.test.mjs tests/service.test.mjs
```

These use disposable SQLite state, a synthetic audio publisher and an isolated REC module peer. They cover News-only denial, unsubscribe and replay, receipt recovery, migration and conditional polling, exact expiry, and stale transfers and cached bytes after removal/re-add. They do not require a deployed service or real feeds.

For cross-repo integration, use sibling `refAInery-noc`, `refAInery-helm` and `refAInery-mess` checkouts with their dependencies installed. Run these commands from their common parent:

```sh
node --test refAInery-rec/tests/integration.mjs refAInery-rec/tests/document-rpc.mjs
# With the sibling NOC podcast routes:
node --test refAInery-rec/tests/podcast-rpc.mjs
make -C refAInery-helm -j4 test analyze
(cd refAInery-helm && bash scripts/test_noc_fixture.sh)
(cd refAInery-helm && podman compose run --rm wasm-preview system-test)
node refAInery-rec/tests/journey.mjs
(cd refAInery-helm && podman compose run --rm wasm-preview)
(cd refAInery-helm && podman compose run --rm ios-preview)
```

The journey uses `pw` and synthetic data. Both `REC_TEST_SHOTS` and the optional fixture directory are relative to the REC checkout. For the manual cross-device variant supply a private temporary directory containing `key.pem` and `cert.pem` (test-only TLS for 127.0.0.1) as the first argument. Use the generated `noc.profile`, fixture CA and SSH reverse tunnel for the printed port on a disposable iOS 6 VM with the `HELM_FILE_FIXTURE=1` IPA. Never use the normal server or an existing device profile. Signal the journey process with SIGUSR1 at each prompt: once after provisioning, again after opening Morning in Kyoto on the phone and reconnecting, finally after observing the phone change from Mark unread to Mark read. Remove the temporary directory and dispose of the session. A successful build, populated preview or valid trace graph is not evidence of a working two-device reader. Keep the legacy NOC routes. Deploy only after verifying shared-client parity, idle changed services and a recoverable prior bundle.
